#include "builtinSpectrum.h"
#include "kiss_fftr.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdlib>
#include <mutex>
#include <thread>
#include <vector>

namespace bk {
namespace {
using Json = nlohmann::json;
constexpr size_t maxFftSize = 32768;
constexpr double pi = 3.14159265358979323846;
using Samples = std::array<std::array<float, maxFftSize>, 4>;
using Clock = std::chrono::steady_clock;

struct Snapshot {
  Samples samples{};
  std::string instanceId;
  uint64_t generation{}, revision{}, subscriptionId{};
  size_t fftSize{};
  double rate{};
  Snapshot() { instanceId.reserve(128); }
};

size_t fftLength(double sampleRate) {
  size_t size = 1024;
  while (double(size) < sampleRate / 14 && size < maxFftSize) size *= 2;
  return size;
}

/** Sum channel powers so anti-phase stereo appears at the same level as in-phase stereo. */
class Fft {
  using Plan = std::unique_ptr<kiss_fftr_state, decltype(&std::free)>;
  Plan plan{nullptr, &std::free};
  std::vector<float> window, input;
  std::vector<kiss_fft_cpx> output;
  std::array<std::vector<double>, 2> power;
  double normalization = 1;
  void configure(size_t size) {
    plan.reset(kiss_fftr_alloc(static_cast<int>(size), 0, nullptr, nullptr));
    window.resize(size); input.resize(size); output.resize(size / 2 + 1);
    for (auto& spectrum : power) spectrum.resize(output.size());
    double total = 0;
    for (size_t i = 0; i < size; ++i) {
      window[i] = float(0.5 - 0.5 * std::cos(2 * pi * double(i) / double(size - 1)));
      total += window[i];
    }
    normalization = 2 / total;
  }

public:
  Json analyze(const Snapshot& value) {
    if (window.size() != value.fftSize) configure(value.fftSize);
    if (!plan) return {};
    for (auto& spectrum : power) std::fill(spectrum.begin(), spectrum.end(), 0);
    for (size_t channel = 0; channel < value.samples.size(); ++channel) {
      for (size_t i = 0; i < value.fftSize; ++i)
        input[i] = std::isfinite(value.samples[channel][i]) ? value.samples[channel][i] * window[i] : 0;
      kiss_fftr(plan.get(), input.data(), output.data());
      for (size_t bin = 0; bin < output.size(); ++bin) {
        const double real = output[bin].r * normalization, imaginary = output[bin].i * normalization;
        power[channel / 2][bin] += (real * real + imaginary * imaginary) * 0.5;
      }
    }
    std::vector<double> frequencies, before, after;
    const double spacing = value.rate / double(value.fftSize);
    size_t next = 1;
    const auto end = std::min(output.size() - 1, size_t(24000 / spacing));
    while (next <= end) {
      // Combine adjacent bins at high frequencies, retaining roughly 24 points per octave.
      const size_t first = next;
      next = std::min(end + 1, std::max(first + 1, size_t(std::round(double(first) * 1.0293022366))));
      frequencies.push_back(spacing * std::sqrt(double(first * (next - 1))));
      const auto getDb = [&](size_t tap) {
        const double energy = *std::max_element(power[tap].begin() + first, power[tap].begin() + next);
        return std::clamp(10 * std::log10(std::max(1e-14, energy)), -140.0, 60.0);
      };
      before.push_back(getDb(0));
      after.push_back(getDb(1));
    }
    return {{"type", "builtin-spectrum"}, {"instanceId", value.instanceId}, {"generation", value.generation},
            {"subscriptionId", value.subscriptionId}, {"sampleRate", value.rate}, {"frequencies", std::move(frequencies)},
            {"before", std::move(before)}, {"after", std::move(after)}};
  }
};
}

struct BuiltinSpectrum::State {
  double rate = 48000;
  size_t size = fftLength(rate), head = 0, retained = 0;
  std::string instanceId;
  uint64_t generation = 0, subscriptionId = 0;
  Clock::time_point lastScheduled{};
  Samples ring{};
  std::atomic<uint64_t> revision{0};

  std::mutex mutex;
  std::condition_variable ready;
  bool running = true, queued = false;
  std::unique_ptr<Snapshot> pending = std::make_unique<Snapshot>();
  std::function<void(Json)> emit;
  std::thread thread;

  explicit State(std::function<void(Json)> callback) : emit(std::move(callback)), thread([this] { run(); }) {}

  void clear() {
    revision.fetch_add(1, std::memory_order_release);
    head = retained = 0;
    lastScheduled = {};
  }

  void copy(const float* pcm, int frames, size_t offset) {
    for (size_t channel = 0; channel < 2; ++channel)
      for (int i = 0; i < frames; ++i) ring[offset + channel][(head + size_t(i)) % size] = pcm[channel * size_t(frames) + size_t(i)];
  }

  void publish(int frames) {
    head = (head + size_t(frames)) % size;
    retained = std::min(size, retained + size_t(frames));
    const auto now = Clock::now();
    if (retained < size || now - lastScheduled < std::chrono::milliseconds(40)) return;
    std::unique_lock<std::mutex> lock(mutex, std::try_to_lock);
    if (!lock.owns_lock()) return;
    pending->instanceId = instanceId;
    pending->rate = rate;
    pending->fftSize = size;
    pending->generation = generation;
    pending->subscriptionId = subscriptionId;
    pending->revision = revision.load(std::memory_order_acquire);
    for (size_t channel = 0; channel < ring.size(); ++channel) {
      std::copy(ring[channel].begin() + head, ring[channel].begin() + size, pending->samples[channel].begin());
      std::copy_n(ring[channel].begin(), head, pending->samples[channel].begin() + size - head);
    }
    queued = true;
    lastScheduled = now;
    ready.notify_one();
  }

  void run() {
    auto snapshot = std::make_unique<Snapshot>();
    Fft fft;
    for (;;) {
      {
        std::unique_lock<std::mutex> lock(mutex);
        ready.wait(lock, [&] { return queued || !running; });
        if (!running) return;
        snapshot.swap(pending);
        queued = false;
      }
      try {
        if (snapshot->revision != revision.load(std::memory_order_acquire)) continue;
        auto result = fft.analyze(*snapshot);
        if (!result.is_null() && snapshot->revision == revision.load(std::memory_order_acquire)) emit(std::move(result));
      } catch (const std::exception&) {
        // The visualizer is best effort; a missed frame must not stop playback.
      }
    }
  }

  void stop() {
    {
      std::lock_guard<std::mutex> lock(mutex);
      running = false;
    }
    ready.notify_one();
    if (thread.joinable()) thread.join();
  }
};

BuiltinSpectrum::BuiltinSpectrum(std::function<void(Json)> emit) : state(std::make_unique<State>(std::move(emit))) {}
BuiltinSpectrum::~BuiltinSpectrum() { stop(); }
void BuiltinSpectrum::select(std::string instanceId, uint64_t subscriptionId) {
  if (state->instanceId == instanceId && state->subscriptionId == subscriptionId) return;
  state->instanceId = std::move(instanceId);
  state->subscriptionId = subscriptionId;
  state->clear();
}
bool BuiltinSpectrum::selected(const std::string& instanceId) const { return state->instanceId == instanceId; }
void BuiltinSpectrum::configure(double rate) {
  if (state->rate == rate) return;
  state->rate = rate;
  state->size = fftLength(rate);
  state->clear();
}
void BuiltinSpectrum::reset() { state->clear(); }
void BuiltinSpectrum::before(const float* pcm, int frames, uint64_t generation) {
  if (state->generation != generation) { state->clear(); state->generation = generation; }
  state->copy(pcm, frames, 0);
}
void BuiltinSpectrum::after(const float* pcm, int frames) { state->copy(pcm, frames, 2); state->publish(frames); }
void BuiltinSpectrum::stop() { state->stop(); }

}
