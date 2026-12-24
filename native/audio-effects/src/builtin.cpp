#include "builtin.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <stdexcept>
#include <variant>
#include <vector>

namespace bk {
namespace {
using Json = nlohmann::json;
constexpr double pi = 3.14159265358979323846;
constexpr size_t maximumSections = 80;

double number(const Json& object, const char* key, double fallback, double min, double max) {
  auto value = object.find(key);
  if (value == object.end()) return fallback;
  if (!value->is_number()) throw std::runtime_error(std::string("Invalid built-in parameter: ") + key);
  double result = value->get<double>();
  if (!std::isfinite(result)) throw std::runtime_error(std::string("Non-finite built-in parameter: ") + key);
  return std::clamp(result, min, max);
}

double percent(const Json& object, const char* key, double fallback, double max = 100) {
  return number(object, key, fallback, 0, max) * 0.01;
}

double frequency(const Json& object, const char* key, double fallback, double rate) {
  return std::min(number(object, key, fallback, 10, 24000), rate * 0.475);
}

double pole(double hz, double rate) {
  return 1 - std::exp(-2 * pi * hz / rate);
}

double fadeStep(double rate, double seconds = 0.02) {
  return 1 - std::exp(-1.0 / (rate * seconds));
}

// Preserve silence in recursive paths and recover promptly from non-finite input.
double clean(double value) {
  return std::isfinite(value) && std::abs(value) >= 1e-24 ? value : 0;
}

struct Coefficients {
  double b0 = 1, b1 = 0, b2 = 0, a1 = 0, a2 = 0;
};

struct Section {
  Coefficients coefficients;
  uint64_t key = 0;
};

struct EqPlan {
  std::array<Section, maximumSections> sections{};
  size_t count = 0;
  double gain = 1;
};

Coefficients filter(const std::string& type, double hz, double gain, double q, double rate) {
  const double phase = 2 * pi * hz / rate;
  const double cosine = std::cos(phase), sine = std::sin(phase), alpha = sine / (2 * q);
  const double amplitude = std::pow(10, gain / 40);
  double b0 = 0, b1 = 0, b2 = 0, a0 = 0, a1 = 0, a2 = 0;
  if (type == "lowCut" || type == "highCut") {
    const double sign = type == "lowCut" ? -1 : 1;
    b0 = b2 = (1 - sign * cosine) / 2;
    b1 = sign * (1 - sign * cosine);
    a0 = 1 + alpha; a1 = -2 * cosine; a2 = 1 - alpha;
  } else if (type == "bell") {
    b0 = 1 + alpha * amplitude; b1 = -2 * cosine; b2 = 1 - alpha * amplitude;
    a0 = 1 + alpha / amplitude; a1 = -2 * cosine; a2 = 1 - alpha / amplitude;
  } else {
    const double sum = amplitude + 1, difference = amplitude - 1;
    const double beta = 2 * std::sqrt(amplitude) * alpha;
    const double sign = type == "lowShelf" ? 1 : -1;
    b0 = amplitude * (sum - sign * difference * cosine + beta);
    b1 = sign * 2 * amplitude * (difference - sign * sum * cosine);
    b2 = amplitude * (sum - sign * difference * cosine - beta);
    a0 = sum + sign * difference * cosine + beta;
    a1 = -sign * 2 * (difference + sign * sum * cosine);
    a2 = sum + sign * difference * cosine - beta;
  }
  return {b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0};
}

uint64_t bandKey(const std::string& id, const std::string& type, int stage) {
  uint64_t hash = 14695981039346656037ull;
  for (unsigned char byte : id) hash = (hash ^ byte) * 1099511628211ull;
  for (unsigned char byte : type) hash = (hash ^ byte) * 1099511628211ull;
  return (hash ^ static_cast<uint64_t>(stage)) * 1099511628211ull;
}

EqPlan eqPlan(const Json& values, double rate) {
  EqPlan result;
  result.gain = std::pow(10, number(values, "outputGain", 0, -24, 24) / 20);
  auto bands = values.find("bands");
  if (bands == values.end()) return result;
  if (!bands->is_array() || bands->size() > 20) throw std::runtime_error("An EQ supports up to 20 bands");
  std::vector<std::string> identities;
  for (const auto& band : *bands) {
    if (!band.is_object()) throw std::runtime_error("Invalid EQ band");
    const auto id = band.at("id").get<std::string>();
    if (id.empty() || id.size() > 128 || std::find(identities.begin(), identities.end(), id) != identities.end())
      throw std::runtime_error("Duplicate or invalid EQ band ID");
    identities.push_back(id);
    const auto type = band.at("type").get<std::string>();
    const bool cut = type == "lowCut" || type == "highCut";
    if (!cut && type != "bell" && type != "lowShelf" && type != "highShelf")
      throw std::runtime_error("Unknown EQ band type");
    if (!band.value("enabled", true)) continue;
    const double hz = frequency(band, "frequency", 1000, rate);
    const double gain = number(band, "gain", 0, -24, 24);
    const double q = number(band, "q", 0.7071067811865476, 0.1, 30);
    const double slope = number(band, "slope", 12, 12, 48);
    if (cut && slope != 12 && slope != 24 && slope != 36 && slope != 48)
      throw std::runtime_error("Unsupported EQ cut slope");
    const int stages = cut ? static_cast<int>(slope) / 12 : 1;
    for (int stage = 0; stage < stages; ++stage) {
      const double stageQ = cut ? 1 / (2 * std::cos((2 * stage + 1) * pi / (4 * stages))) : q;
      result.sections[result.count++] = {filter(type, hz, gain, stageQ, rate), bandKey(id, type, stage)};
    }
  }
  return result;
}

struct FilterState {
  double z1 = 0, z2 = 0;
  double process(double input, const Coefficients& c) {
    const double result = clean(input * c.b0 + z1);
    z1 = clean(input * c.b1 - result * c.a1 + z2);
    z2 = clean(input * c.b2 - result * c.a2);
    return result;
  }
};

struct EqBank {
  EqPlan plan;
  std::array<std::array<FilterState, 2>, maximumSections> states{};
  double process(double input, size_t channel) {
    for (size_t i = 0; i < plan.count; ++i) input = states[i][channel].process(input, plan.sections[i].coefficients);
    return input * plan.gain;
  }
};

// Run two stable filters during edits. Interpolating poles can make a changing high-Q filter unstable.
struct Equalizer {
  EqBank active, incoming;
  EqPlan latest;
  bool pending = false;
  int remaining = 0;
  int transitionFrames;
  explicit Equalizer(double rate, const EqPlan& plan) : latest(plan), transitionFrames(std::max(1, int(rate * 0.025))) {
    active.plan = plan;
  }
  void update(const EqPlan& plan) { latest = plan; pending = true; }
  void reset() { active = {}; active.plan = latest; incoming = {}; pending = false; remaining = 0; }
  void startTransition() {
    incoming.plan = latest;
    for (size_t i = 0; i < incoming.plan.count; ++i) {
      incoming.states[i] = {};
      if (i < active.plan.count && incoming.plan.sections[i].key == active.plan.sections[i].key)
        incoming.states[i] = active.states[i];
    }
    pending = false;
    remaining = transitionFrames;
  }
  std::array<double, 2> process(const std::array<double, 2>& input) {
    if (!remaining && pending) startTransition();
    std::array<double, 2> result{active.process(input[0], 0), active.process(input[1], 1)};
    if (remaining) {
      const double mix = 1 - double(remaining) / transitionFrames;
      for (size_t channel = 0; channel < result.size(); ++channel)
        result[channel] += (incoming.process(input[channel], channel) - result[channel]) * mix;
      if (!--remaining) std::swap(active, incoming);
    }
    return result;
  }
};

struct Ring {
  std::vector<float> samples;
  size_t head = 0, retained = 0;
  Ring() = default;
  explicit Ring(size_t capacity) : samples(capacity, 0) {}
  void reset() { head = retained = 0; }
  void push(double value) {
    samples[head] = static_cast<float>(std::clamp(clean(value), -1e12, 1e12));
    if (++head == samples.size()) head = 0;
    if (retained < samples.size()) ++retained;
  }
  double read(double frames) const {
    const double delay = std::clamp(frames, 1.0, double(samples.size() - 2));
    const auto recent = static_cast<size_t>(delay);
    if (recent > retained) return 0;
    const size_t index = head >= recent ? head - recent : head + samples.size() - recent;
    const size_t earlier = index ? index - 1 : samples.size() - 1;
    const double next = recent < retained ? samples[earlier] : 0;
    return samples[index] + (next - samples[index]) * (delay - double(recent));
  }
};

struct WetFilter {
  double low = 0, high = 0;
  double process(double input, double lowPole, double highPole) {
    low = clean(low + (input - low) * lowPole);
    const double cut = input - low;
    high = clean(high + (cut - high) * highPole);
    return high;
  }
};

struct DelayPlan {
  double time = 0, feedback = 0, reverb = 0, low = 0, high = 0, depth = 0, rate = 0, dry = 0, wet = 0;
};

DelayPlan delayPlan(const Json& values, double rate) {
  return {
    number(values, "time", 320, 1, 3000) * rate / 1000,
    percent(values, "feedback", 32, 98), percent(values, "reverb", 0),
    pole(frequency(values, "lowCut", 70, rate), rate), pole(frequency(values, "highCut", 8500, rate), rate),
    percent(values, "modDepth", 0) * rate * 0.008, number(values, "modRate", 0.5, 0.01, 20) / rate,
    percent(values, "dry", 100), percent(values, "wet", 27)
  };
}

// Fixed short, damped feedback paths form a stereo reverb send for the repeats.
struct RepeatReverb {
  std::array<Ring, 4> lines;
  std::array<double, 4> damping{};
  std::array<double, 4> lengths;
  explicit RepeatReverb(double rate) : lengths{rate * 0.0211, rate * 0.0283, rate * 0.0317, rate * 0.0379} {
    for (size_t i = 0; i < lines.size(); ++i) lines[i] = Ring(static_cast<size_t>(lengths[i]) + 4);
  }
  void reset() { for (auto& line : lines) line.reset(); damping = {}; }
  std::array<double, 2> process(const std::array<double, 2>& input) {
    std::array<double, 4> output{};
    double sum = 0;
    for (size_t i = 0; i < lines.size(); ++i) {
      output[i] = lines[i].read(lengths[i]);
      damping[i] = clean(damping[i] + 0.22 * (output[i] - damping[i]));
      sum += damping[i];
    }
    for (size_t i = 0; i < lines.size(); ++i)
      lines[i].push(input[i % 2] * (i < 2 ? 0.45 : -0.45) + 0.69 * (damping[i] - sum * 0.5));
    return {(output[0] - output[3]) * 0.65, (output[1] - output[2]) * 0.65};
  }
};

struct Delay {
  DelayPlan current, desired;
  double fromTime, toTime, phase = 0;
  int fadeFrames, remaining = 0;
  double smoothing;
  std::array<Ring, 2> lines;
  std::array<WetFilter, 2> filters;
  RepeatReverb reverb;
  Delay(double rate, const DelayPlan& plan) : current(plan), desired(plan), fromTime(plan.time), toTime(plan.time),
    fadeFrames(std::max(1, int(rate * 0.025))), smoothing(fadeStep(rate)),
    lines{Ring(size_t(rate * 3.01) + 4), Ring(size_t(rate * 3.01) + 4)}, reverb(rate) {}
  void update(const DelayPlan& plan) { desired = plan; }
  void reset() {
    current = desired; fromTime = toTime = desired.time; remaining = 0; phase = 0;
    for (auto& line : lines) line.reset();
    filters = {};
    reverb.reset();
  }
  std::array<double, 2> process(const std::array<double, 2>& input) {
    if (!remaining && desired.time != toTime) {
      fromTime = toTime; toTime = desired.time; remaining = fadeFrames;
    }
    for (auto member : {&DelayPlan::feedback, &DelayPlan::reverb, &DelayPlan::low, &DelayPlan::high,
                          &DelayPlan::depth, &DelayPlan::rate, &DelayPlan::dry, &DelayPlan::wet})
      current.*member += (desired.*member - current.*member) * smoothing;
    phase += current.rate;
    if (phase >= 1) phase -= 1;
    const double mix = 1 - double(remaining) / fadeFrames;
    std::array<double, 2> repeats{};
    for (size_t channel = 0; channel < lines.size(); ++channel) {
      const double modulation = current.depth ? current.depth * std::sin(2 * pi * (phase + double(channel) * 0.25)) : 0;
      const double to = lines[channel].read(toTime + modulation);
      const double from = remaining ? lines[channel].read(fromTime + modulation) : to;
      repeats[channel] = filters[channel].process(from + (to - from) * mix, current.low, current.high);
      lines[channel].push(input[channel] + current.feedback * repeats[channel]);
    }
    if (remaining) --remaining;
    const auto space = reverb.process({repeats[0] * current.reverb, repeats[1] * current.reverb});
    return {input[0] * current.dry + (repeats[0] + space[0]) * current.wet,
            input[1] * current.dry + (repeats[1] + space[1]) * current.wet};
  }
};

struct ReverbPlan {
  double scale = 0, preDelay = 0, lateDelay = 0, low = 0, high = 0, depth = 0, rate = 0, diffusion = 0;
  double crossover = 0, damping = 0, dry = 0, early = 0, wet = 0;
  std::array<double, 8> lowFeedback{}, highFeedback{};
  double decay = 0, lowDecay = 0;
};

constexpr std::array<double, 8> reverbLengths{0.0297, 0.0331, 0.0397, 0.0443, 0.0499, 0.0533, 0.0587, 0.0637};
constexpr std::array<double, 6> earlyLengths{0.0031, 0.0059, 0.0119, 0.0173, 0.0237, 0.0311};

ReverbPlan reverbPlan(const Json& values, double rate) {
  ReverbPlan result;
  result.scale = 0.35 + percent(values, "size", 45) * 1.1;
  result.preDelay = number(values, "preDelay", 15, 0, 500) * rate / 1000;
  result.lateDelay = number(values, "lateDelay", 20, 0, 250) * rate / 1000;
  result.low = pole(frequency(values, "lowCut", 80, rate), rate);
  result.high = pole(frequency(values, "highCut", 12000, rate), rate);
  result.depth = percent(values, "modDepth", 12) * rate * 0.003;
  result.rate = number(values, "modRate", 0.6, 0.01, 20) / rate;
  result.diffusion = percent(values, "diffusion", 70);
  result.crossover = pole(frequency(values, "crossover", 250, rate), rate);
  result.damping = pole(std::min(rate * 0.475, 20000 - 19400 * percent(values, "damping", 40)), rate);
  result.dry = percent(values, "dry", 100);
  result.early = percent(values, "early", 18);
  result.wet = percent(values, "wet", 23);
  result.decay = number(values, "decay", 1.8, 0.1, 20);
  result.lowDecay = result.decay * number(values, "bassMultiplier", 1, 0.25, 4);
  for (size_t i = 0; i < reverbLengths.size(); ++i) {
    result.highFeedback[i] = std::min(0.998, std::pow(10, -3 * reverbLengths[i] * result.scale / result.decay));
    result.lowFeedback[i] = std::min(0.998, std::pow(10, -3 * reverbLengths[i] * result.scale / result.lowDecay));
  }
  return result;
}

struct Reverb {
  ReverbPlan current, desired;
  double sampleRate, smoothing, phase = 0;
  std::array<Ring, 2> pre;
  std::array<Ring, 8> lines;
  std::array<WetFilter, 2> filters;
  std::array<double, 8> low{}, feedback{};
  Reverb(double rate, const ReverbPlan& plan) : current(plan), desired(plan), sampleRate(rate), smoothing(fadeStep(rate)),
    pre{Ring(size_t(rate * 0.76) + 4), Ring(size_t(rate * 0.76) + 4)} {
    for (size_t i = 0; i < lines.size(); ++i) lines[i] = Ring(size_t(rate * (reverbLengths[i] * 1.45 + 0.004)) + 4);
  }
  void update(const ReverbPlan& plan) { desired = plan; }
  void reset() {
    current = desired; phase = 0;
    for (auto& line : pre) line.reset();
    for (auto& line : lines) line.reset();
    filters = {}; low = {}; feedback = {};
  }

  // Split early reflections from the late, modulated Householder feedback network.
  std::array<double, 2> process(const std::array<double, 2>& input) {
    for (auto member : {&ReverbPlan::scale, &ReverbPlan::preDelay, &ReverbPlan::lateDelay, &ReverbPlan::low,
                          &ReverbPlan::high, &ReverbPlan::depth, &ReverbPlan::rate, &ReverbPlan::diffusion,
                          &ReverbPlan::crossover, &ReverbPlan::damping, &ReverbPlan::dry, &ReverbPlan::early, &ReverbPlan::wet})
      current.*member += (desired.*member - current.*member) * smoothing;
    phase += current.rate;
    if (phase >= 1) phase -= 1;
    std::array<double, 2> early{}, feed{};
    for (size_t channel = 0; channel < pre.size(); ++channel) {
      const double shaped = filters[channel].process(input[channel], current.low, current.high);
      const double delay = current.preDelay + current.lateDelay;
      feed[channel] = delay < 1 ? shaped : pre[channel].read(delay);
      for (size_t tap = 0; tap < earlyLengths.size(); ++tap) {
        const size_t source = tap % 2 ? 1 - channel : channel;
        const double frames = current.preDelay + earlyLengths[tap] * current.scale * sampleRate;
        const double strength = tap < 2 ? 1 : current.diffusion;
        early[channel] += pre[source].read(frames) * strength * (tap % 2 ? -0.23 : 0.33) / (1 + 0.36 * double(tap));
      }
      // Both channels are read before either write so left and right have matching delay clocks.
    }
    for (size_t channel = 0; channel < pre.size(); ++channel)
      pre[channel].push(filters[channel].high);

    std::array<double, 8> outputs{};
    double sum = 0;
    for (size_t i = 0; i < lines.size(); ++i) {
      current.lowFeedback[i] += (desired.lowFeedback[i] - current.lowFeedback[i]) * smoothing;
      current.highFeedback[i] += (desired.highFeedback[i] - current.highFeedback[i]) * smoothing;
      const double modulation = current.depth ? current.depth * std::sin(2 * pi * (phase + double(i) / double(lines.size()))) : 0;
      outputs[i] = lines[i].read(reverbLengths[i] * current.scale * sampleRate + modulation);
      low[i] = clean(low[i] + (outputs[i] - low[i]) * current.crossover);
      // Recombine the complementary bands before damping. Filtering only the high branch
      // shifts its phase relative to the low branch and can push the loop gain above one.
      const double high = outputs[i] - low[i];
      const double combined = low[i] * current.lowFeedback[i] + high * current.highFeedback[i];
      feedback[i] = clean(feedback[i] + (combined - feedback[i]) * current.damping);
      sum += feedback[i];
    }
    // The diffusion interpolation keeps the gain of the mixing matrix at or below unity.
    for (size_t i = 0; i < lines.size(); ++i)
      lines[i].push(feed[i % 2] * (i < 4 ? 0.35 : -0.35) + feedback[i] - current.diffusion * sum / 4);
    const double left = (outputs[0] - outputs[3] - outputs[4] + outputs[7]) * 0.5;
    const double right = (outputs[1] - outputs[2] - outputs[5] + outputs[6]) * 0.5;
    return {input[0] * current.dry + early[0] * current.early + left * current.wet,
            input[1] * current.dry + early[1] * current.early + right * current.wet};
  }
};
}

struct BuiltinEffect::Parameters {
  std::variant<EqPlan, ReverbPlan, DelayPlan> plan;
};

struct BuiltinEffect::Dsp {
  std::variant<Equalizer, Reverb, Delay> effect;
  double bypassMix = -1;
  double bypassStep;
  Dsp(double rate, const EqPlan& plan) : effect(std::in_place_type<Equalizer>, rate, plan), bypassStep(1 / (rate * 0.012)) {}
  Dsp(double rate, const ReverbPlan& plan) : effect(std::in_place_type<Reverb>, rate, plan), bypassStep(1 / (rate * 0.012)) {}
  Dsp(double rate, const DelayPlan& plan) : effect(std::in_place_type<Delay>, rate, plan), bypassStep(1 / (rate * 0.012)) {}
};

BuiltinKind builtinKind(const std::string& name) {
  if (name == "eq") return BuiltinKind::equalizer;
  if (name == "reverb") return BuiltinKind::reverb;
  if (name == "delay") return BuiltinKind::delay;
  throw std::runtime_error("Unknown built-in effect");
}

BuiltinEffect::BuiltinEffect(BuiltinKind effectKind, double rate, const Json& values) : kind(effectKind), sampleRate(rate) {
  const auto parameters = compile(values);
  dsp = std::visit([rate](const auto& plan) { return std::make_unique<Dsp>(rate, plan); }, parameters->plan);
}
BuiltinEffect::~BuiltinEffect() = default;

std::shared_ptr<const BuiltinEffect::Parameters> BuiltinEffect::compile(const Json& values) const {
  if (!values.is_object()) throw std::runtime_error("Built-in parameters must be an object");
  switch (kind) {
    case BuiltinKind::equalizer: return std::make_shared<Parameters>(Parameters{eqPlan(values, sampleRate)});
    case BuiltinKind::reverb: return std::make_shared<Parameters>(Parameters{reverbPlan(values, sampleRate)});
    case BuiltinKind::delay: return std::make_shared<Parameters>(Parameters{delayPlan(values, sampleRate)});
  }
  throw std::runtime_error("Unknown built-in effect");
}

void BuiltinEffect::update(const std::shared_ptr<const Parameters>& parameters) {
  switch (kind) {
    case BuiltinKind::equalizer: std::get<Equalizer>(dsp->effect).update(std::get<EqPlan>(parameters->plan)); break;
    case BuiltinKind::reverb: std::get<Reverb>(dsp->effect).update(std::get<ReverbPlan>(parameters->plan)); break;
    case BuiltinKind::delay: std::get<Delay>(dsp->effect).update(std::get<DelayPlan>(parameters->plan)); break;
  }
}

void BuiltinEffect::reset() {
  dsp->bypassMix = -1;
  std::visit([](auto& effect) { effect.reset(); }, dsp->effect);
}

void BuiltinEffect::process(float* pcm, int frames, bool bypassed) {
  const double target = bypassed ? 0 : 1;
  if (dsp->bypassMix < 0) dsp->bypassMix = target;
  if (bypassed && dsp->bypassMix <= 0) return;
  std::visit([&](auto& effect) {
    for (int frame = 0; frame < frames; ++frame) {
      const std::array<double, 2> input{clean(pcm[frame]), clean(pcm[frames + frame])};
      const auto result = effect.process(input);
      dsp->bypassMix += std::clamp(target - dsp->bypassMix, -dsp->bypassStep, dsp->bypassStep);
      for (size_t channel = 0; channel < result.size(); ++channel) {
        const double sample = input[channel] + (result[channel] - input[channel]) * dsp->bypassMix;
        pcm[channel * size_t(frames) + size_t(frame)] = static_cast<float>(std::clamp(clean(sample), -1e12, 1e12));
      }
      if (bypassed && dsp->bypassMix <= 0) {
        effect.reset();
        break;
      }
    }
  }, dsp->effect);
}

uint32_t BuiltinEffect::tailSamples() const {
  double seconds = 0;
  if (kind == BuiltinKind::delay) {
    const auto& plan = std::get<Delay>(dsp->effect).desired;
    if (plan.wet == 0) return 0;
    const double repeats = plan.feedback > 0 ? 1 + std::ceil(std::log(0.001) / std::log(plan.feedback)) : 1;
    seconds = repeats * (plan.time + plan.depth) / sampleRate + (plan.reverb > 0 ? 0.8 : 0);
  } else if (kind == BuiltinKind::reverb) {
    const auto& plan = std::get<Reverb>(dsp->effect).desired;
    const double early = plan.early > 0 ? earlyLengths.back() * plan.scale : 0;
    const double late = plan.wet > 0 ? plan.lateDelay / sampleRate + reverbLengths.back() * plan.scale + std::max(plan.decay, plan.lowDecay) : 0;
    if (early == 0 && late == 0) return 0;
    seconds = plan.preDelay / sampleRate + std::max(early, late);
  }
  return static_cast<uint32_t>(std::ceil(seconds * sampleRate));
}
}
