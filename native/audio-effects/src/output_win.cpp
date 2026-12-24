#include <windows.h>
#include <audioclient.h>
#include <avrt.h>
#include <mmdeviceapi.h>
#include <wrl/client.h>
#include <propvarutil.h>
#include <functiondiscoverykeys_devpkey.h>
#include <fcntl.h>
#include <io.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

#include <nlohmann/json.hpp>

namespace {

using Microsoft::WRL::ComPtr;
using Json = nlohmann::json;
constexpr size_t blockFrames = 512;
constexpr size_t maxBlocks = 24;
constexpr unsigned maxHeaderBytes = 128 * 1024;
constexpr size_t samplesPerBlock = blockFrames * 2;
constexpr GUID pcmSubtype{ 1, 0, 0x0010, { 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71 } };
constexpr GUID floatSubtype{ 3, 0, 0x0010, { 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71 } };

struct SoundError : std::runtime_error {
  HRESULT status;
  SoundError(const char* operation, HRESULT result) : std::runtime_error(operation), status(result) {}
};

void check(HRESULT status, const char* operation) {
  if (FAILED(status)) throw SoundError(operation, status);
}

const char* errorCode(HRESULT status) {
  switch (status) {
    case AUDCLNT_E_DEVICE_IN_USE: return "DEVICE_IN_USE";
    case AUDCLNT_E_DEVICE_INVALIDATED:
    case HRESULT_FROM_WIN32(ERROR_NOT_FOUND): return "DEVICE_UNAVAILABLE";
    case AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED: return "EXCLUSIVE_DISABLED";
    case AUDCLNT_E_UNSUPPORTED_FORMAT: return "UNSUPPORTED_FORMAT";
    case HRESULT_FROM_WIN32(ERROR_TIMEOUT): return "OUTPUT_TIMEOUT";
    default: return "OUTPUT_FAILED";
  }
}

std::string toUtf8(const wchar_t* source) {
  if (!source || !*source) return {};
  const int length = lstrlenW(source);
  const int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, source, length, nullptr, 0, nullptr, nullptr);
  if (size <= 0) throw std::runtime_error("Invalid Windows device name");
  std::string result(size, '\0');
  WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, source, length, result.data(), size, nullptr, nullptr);
  return result;
}

std::wstring toWide(const std::string& source) {
  if (source.empty()) return {};
  const auto length = static_cast<int>(source.size());
  const int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, source.data(), length, nullptr, 0);
  if (size <= 0) throw std::runtime_error("Invalid Windows device ID");
  std::wstring result(size, L'\0');
  MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, source.data(), length, result.data(), size);
  return result;
}

ComPtr<IMMDeviceEnumerator> deviceEnumerator() {
  ComPtr<IMMDeviceEnumerator> devices;
  check(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&devices)),
        "Enumerating Windows output endpoints");
  return devices;
}

Json listDevices() {
  auto devices = deviceEnumerator();
  ComPtr<IMMDeviceCollection> collection;
  check(devices->EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE, &collection), "Reading active Windows output endpoints");
  UINT count = 0;
  check(collection->GetCount(&count), "Counting Windows output endpoints");
  auto result = Json::array();
  for (UINT index = 0; index < std::min(count, 128u); ++index) {
    ComPtr<IMMDevice> device;
    if (FAILED(collection->Item(index, &device))) continue;
    LPWSTR rawId = nullptr;
    if (FAILED(device->GetId(&rawId))) continue;
    const std::unique_ptr<wchar_t, decltype(&CoTaskMemFree)> id(rawId, CoTaskMemFree);
    auto label = std::string{};
    ComPtr<IPropertyStore> properties;
    if (SUCCEEDED(device->OpenPropertyStore(STGM_READ, &properties))) {
      PROPVARIANT name;
      PropVariantInit(&name);
      if (SUCCEEDED(properties->GetValue(PKEY_Device_FriendlyName, &name)) && name.vt == VT_LPWSTR)
        label = toUtf8(name.pwszVal);
      PropVariantClear(&name);
    }
    result.push_back({ { "id", toUtf8(id.get()) }, { "label", label } });
  }
  return result;
}

/** The audio bridge uses the existing 8-byte JSON/float frame format with stricter limits for this endpoint. */
void send(const Json& message) {
  const auto data = message.dump();
  const uint32_t header[2] = { static_cast<uint32_t>(data.size()), 0 };
  if (fwrite(header, sizeof(header), 1, stdout) != 1 ||
      fwrite(data.data(), data.size(), 1, stdout) != 1 || fflush(stdout) == EOF)
    throw std::runtime_error("Writing Windows audio output status");
}

struct Command {
  Json header;
  std::array<float, samplesPerBlock> samples{};
};

bool receive(Command& command) {
  uint32_t sizes[2] = {};
  if (fread(sizes, sizeof(sizes), 1, stdin) != 1) return false;
  if (!sizes[0] || sizes[0] > maxHeaderBytes || (sizes[1] && sizes[1] != sizeof(command.samples)))
    throw std::runtime_error("Invalid Windows audio output frame length");
  std::string header(sizes[0], '\0');
  if (fread(header.data(), sizes[0], 1, stdin) != 1 ||
      (sizes[1] && fread(command.samples.data(), sizes[1], 1, stdin) != 1)) return false;
  command.header = Json::parse(header);
  if (!command.header.is_object() || (command.header.value("type", "") == "pcm") != (sizes[1] != 0))
    throw std::runtime_error("Invalid Windows audio output command");
  return true;
}

class Event {
public:
  HANDLE handle = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  Event() {
    if (!handle) check(HRESULT_FROM_WIN32(GetLastError()), "Creating Windows audio output event");
  }
  ~Event() { CloseHandle(handle); }
  Event(const Event&) = delete;
  Event& operator=(const Event&) = delete;
};

/** Read the helper's stdin off the audio thread, then signal a bounded queue or parent disconnect. */
class Input {
  std::mutex mutex;
  std::deque<Command> commands;
  std::atomic<bool> quitting{false};
  std::atomic<bool> ended{false};
  std::atomic<bool> invalid{false};
  std::thread reader;

public:
  Event available;
  void start() {
    reader = std::thread([this] {
      try {
        while (!quitting) {
          Command command;
          if (!receive(command)) break;
          {
            std::lock_guard lock(mutex);
            if (commands.size() >= maxBlocks + 2) throw std::runtime_error("Windows audio output input queue overflow");
            commands.push_back(std::move(command));
          }
          SetEvent(available.handle);
        }
      } catch (...) { invalid = true; }
      ended = true;
      SetEvent(available.handle);
    });
  }
  ~Input() {
    if (reader.joinable()) {
      quitting = true;
      while (WaitForSingleObject(reader.native_handle(), 10) == WAIT_TIMEOUT)
        CancelSynchronousIo(reader.native_handle());
      reader.join();
    }
  }
  std::deque<Command> take() {
    std::lock_guard lock(mutex);
    if (invalid) throw std::runtime_error("Invalid Windows audio output input stream");
    std::deque<Command> batch;
    commands.swap(batch);
    return batch;
  }
  bool closed() const { return ended; }
};

WAVEFORMATEXTENSIBLE waveFormat(unsigned rate, WORD bits, WORD validBits, bool floating) {
  WAVEFORMATEXTENSIBLE format{};
  format.Format.wFormatTag = WAVE_FORMAT_EXTENSIBLE;
  format.Format.nChannels = 2;
  format.Format.nSamplesPerSec = rate;
  format.Format.wBitsPerSample = bits;
  format.Format.nBlockAlign = bits / 4;
  format.Format.nAvgBytesPerSec = rate * format.Format.nBlockAlign;
  format.Format.cbSize = sizeof(WAVEFORMATEXTENSIBLE) - sizeof(WAVEFORMATEX);
  format.Samples.wValidBitsPerSample = validBits;
  format.dwChannelMask = SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT;
  format.SubFormat = floating ? floatSubtype : pcmSubtype;
  return format;
}

class Output {
  struct Block {
    std::array<float, samplesPerBlock> samples;
    uint32_t sequence;
  };
  struct PlayedRange {
    uint64_t start;
    UINT32 frames;
  };
  ComPtr<IAudioClient> client;
  ComPtr<IAudioRenderClient> renderer;
  ComPtr<IAudioClock> clock;
  Event ready;
  HANDLE priority = nullptr;
  WAVEFORMATEXTENSIBLE format{};
  std::deque<Block> blocks;
  std::deque<PlayedRange> playedRanges;
  size_t frontOffset = 0;
  uint32_t epoch = 0;
  uint64_t submittedFrames = 0;
  uint64_t submittedSignalFrames = 0;
  uint64_t playedFrames = 0;
  uint64_t lastEvent = 0;
  uint64_t lastMessage = GetTickCount64();
  uint64_t lastClock = 0;
  UINT64 frequency = 0;
  UINT32 bufferFrames = 0;
  size_t creditCount = 12;
  DWORD primeFrames = 0;
  unsigned sampleRate;
  bool exclusive;
  bool started = false;

  void activate(IMMDevice* device) {
    client.Reset();
    check(device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(client.GetAddressOf())),
          "Opening the Windows audio device");
  }

  size_t bufferedFrames() const { return blocks.size() * blockFrames - frontOffset; }

  /** A device counter tracks played frames even when WASAPI required silence during an underrun. */
  uint64_t updateClock() {
    UINT64 position = 0;
    check(clock->GetPosition(&position, nullptr), "Reading the Windows audio device clock");
    const auto deviceFrames = static_cast<uint64_t>(static_cast<long double>(position) * sampleRate / frequency);
    while (!playedRanges.empty() && deviceFrames >= playedRanges.front().start + playedRanges.front().frames) {
      playedFrames += playedRanges.front().frames;
      playedRanges.pop_front();
    }
    return deviceFrames;
  }

  Json playbackPosition() {
    const auto deviceFrames = updateClock();
    uint64_t rendered = playedFrames;
    if (!playedRanges.empty() && deviceFrames > playedRanges.front().start)
      rendered += std::min<uint64_t>(playedRanges.front().frames, deviceFrames - playedRanges.front().start);
    return { { "epoch", epoch }, { "renderedFrames", rendered }, { "queuedFrames", bufferedFrames() + submittedSignalFrames - rendered } };
  }

  void writeSample(BYTE* target, float input) const {
    const auto value = std::isfinite(input) ? input : 0.0f;
    if (IsEqualGUID(format.SubFormat, floatSubtype)) {
      const auto sample = std::clamp(value, -1.0f, 1.0f);
      std::memcpy(target, &sample, sizeof(sample));
      return;
    }
    const auto bits = format.Samples.wValidBitsPerSample;
    const int64_t scale = int64_t{1} << (bits - 1);
    const auto integer = std::clamp(std::llround(static_cast<double>(std::clamp(value, -1.0f, 1.0f)) * scale),
                                    -static_cast<long long>(scale), static_cast<long long>(scale) - 1);
    const int32_t sample = static_cast<int32_t>(integer * (int64_t{1} << (format.Format.wBitsPerSample - bits)));
    std::memcpy(target, &sample, format.Format.wBitsPerSample / 8);
  }

  void fill(UINT32 count) {
    if (!count) return;
    BYTE* target = nullptr;
    check(renderer->GetBuffer(count, &target), "Getting the Windows playback buffer");
    const auto fromInput = static_cast<UINT32>(std::min<size_t>(count, bufferedFrames()));
    std::array<uint32_t, maxBlocks> released{};
    size_t releasedCount = 0;
    const auto sampleBytes = format.Format.wBitsPerSample / 8;
    for (UINT32 index = 0; index < fromInput; ++index) {
      auto& block = blocks.front();
      writeSample(target + index * format.Format.nBlockAlign, block.samples[frontOffset]);
      writeSample(target + index * format.Format.nBlockAlign + sampleBytes, block.samples[blockFrames + frontOffset]);
      if (++frontOffset == blockFrames) {
        released[releasedCount++] = block.sequence;
        blocks.pop_front();
        frontOffset = 0;
      }
    }
    if (fromInput && fromInput < count) {
      std::memset(target + fromInput * format.Format.nBlockAlign, 0,
                  static_cast<size_t>(count - fromInput) * format.Format.nBlockAlign);
    }
    check(renderer->ReleaseBuffer(count, fromInput ? 0 : AUDCLNT_BUFFERFLAGS_SILENT), "Committing Windows playback audio");
    if (fromInput) {
      playedRanges.push_back({ submittedFrames, fromInput });
      submittedSignalFrames += fromInput;
    }
    submittedFrames += count;
    if (releasedCount || GetTickCount64() - lastClock >= 50) {
      auto message = playbackPosition();
      for (size_t index = 0; index < releasedCount; ++index) {
        message["type"] = "credit";
        message["sequence"] = released[index];
        send(message);
      }
      if (!releasedCount) {
        message["type"] = "clock";
        send(message);
      }
      lastClock = GetTickCount64();
    }
  }

public:
  Output(const std::string& id, unsigned rate, bool useExclusive) : sampleRate(rate), exclusive(useExclusive) {
    auto devices = deviceEnumerator();
    ComPtr<IMMDevice> endpoint;
    check(id.empty() ? devices->GetDefaultAudioEndpoint(eRender, eMultimedia, &endpoint)
                     : devices->GetDevice(toWide(id).c_str(), &endpoint), "Selecting the Windows output endpoint");
    activate(endpoint.Get());
    if (exclusive) {
      const std::array<WAVEFORMATEXTENSIBLE, 6> candidates{
        waveFormat(rate, 32, 32, true), waveFormat(rate, 32, 24, false), waveFormat(rate, 24, 24, false),
        waveFormat(rate, 32, 32, false), waveFormat(rate, 16, 16, false), waveFormat(rate, 16, 16, false)
      };
      bool found = false;
      for (size_t index = 0; index < candidates.size(); ++index) {
        format = candidates[index];
        if (index == candidates.size() - 1) {
          format.Format.wFormatTag = WAVE_FORMAT_PCM;
          format.Format.cbSize = 0;
        }
        if (client->IsFormatSupported(AUDCLNT_SHAREMODE_EXCLUSIVE, &format.Format, nullptr) == S_OK) {
          found = true;
          break;
        }
      }
      if (!found) check(AUDCLNT_E_UNSUPPORTED_FORMAT, "Negotiating a stereo format at the current sample rate");
      REFERENCE_TIME minimum = 0;
      check(client->GetDevicePeriod(nullptr, &minimum), "Reading the Windows audio device period");
      auto duration = std::max<REFERENCE_TIME>(minimum, 100000);
      auto result = client->Initialize(AUDCLNT_SHAREMODE_EXCLUSIVE, AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                                       duration, duration, &format.Format, nullptr);
      if (result == AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED) {
        UINT32 aligned = 0;
        check(client->GetBufferSize(&aligned), "Aligning the Windows playback buffer");
        duration = std::llround(static_cast<double>(aligned) * 10000000 / sampleRate);
        activate(endpoint.Get());
        result = client->Initialize(AUDCLNT_SHAREMODE_EXCLUSIVE, AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                                    duration, duration, &format.Format, nullptr);
      }
      check(result, "Starting Windows exclusive output");
    } else {
      format = waveFormat(rate, 32, 32, true);
      check(client->Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_EVENTCALLBACK |
                               AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
                               0, 0, &format.Format, nullptr), "Starting Windows shared output");
    }
    check(client->SetEventHandle(ready.handle), "Registering the Windows playback event");
    check(client->GetBufferSize(&bufferFrames), "Reading the Windows playback buffer size");
    check(client->GetService(IID_PPV_ARGS(&renderer)), "Opening the Windows playback buffer");
    check(client->GetService(IID_PPV_ARGS(&clock)), "Opening the Windows audio device clock");
    check(clock->GetFrequency(&frequency), "Reading the Windows audio clock rate");
    if (!frequency || !bufferFrames || bufferFrames > maxBlocks * blockFrames / 2)
      throw std::runtime_error("Unsupported Windows playback buffer");
    primeFrames = std::max<DWORD>(1024, bufferFrames * 2);
    creditCount = std::clamp<size_t>((primeFrames + blockFrames - 1) / blockFrames + 4, 12, maxBlocks);
    DWORD taskIndex = 0;
    priority = AvSetMmThreadCharacteristicsW(L"Pro Audio", &taskIndex);
  }

  ~Output() {
    if (started) client->Stop();
    if (priority) AvRevertMmThreadCharacteristics(priority);
  }

  void run(Input& input) {
    send({ { "type", "ready" }, { "sampleRate", sampleRate }, { "latencyFrames", primeFrames },
           { "credits", creditCount }, { "exclusive", exclusive } });
    const HANDLE events[] = { input.available.handle, ready.handle };
    while (true) {
      const DWORD signaled = WaitForMultipleObjects(2, events, FALSE, 500);
      if (signaled == WAIT_FAILED) check(HRESULT_FROM_WIN32(GetLastError()), "Waiting for Windows audio output");
      if (signaled == WAIT_OBJECT_0) {
        auto batch = input.take();
        // EOF and shutdown must release the device even when an output buffer is full.
        if (input.closed()) return;
        for (auto& command : batch) {
          const auto type = command.header.value("type", "");
          if (type == "shutdown") return;
          if (type == "flush") {
            const auto nextEpoch = command.header.at("epoch").get<uint32_t>();
            if (nextEpoch <= epoch) continue;
            if (started) check(client->Stop(), "Pausing Windows audio output for a seek");
            started = false;
            check(client->Reset(), "Clearing the Windows playback buffer");
            ResetEvent(ready.handle);
            blocks.clear();
            playedRanges.clear();
            frontOffset = 0;
            submittedFrames = submittedSignalFrames = playedFrames = 0;
            epoch = nextEpoch;
            lastMessage = GetTickCount64();
            send({ { "type", "flushed" }, { "epoch", epoch }, { "credits", creditCount } });
            continue;
          }
          if (type != "pcm") throw std::runtime_error("Unknown Windows audio output command");
          if (command.header.at("epoch").get<uint32_t>() != epoch) continue;
          if (blocks.size() >= creditCount) throw std::runtime_error("Windows audio output credit limit exceeded");
          blocks.push_back({ std::move(command.samples), command.header.at("sequence").get<uint32_t>() });
          lastMessage = GetTickCount64();
        }
        if (!started && bufferedFrames() >= primeFrames) {
          fill(bufferFrames);
          check(client->Start(), "Playing to the Windows audio device");
          started = true;
          lastEvent = GetTickCount64();
        }
      }
      if (signaled == WAIT_OBJECT_0 + 1 && started) {
        UINT32 count = bufferFrames;
        if (!exclusive) {
          UINT32 padding = 0;
          check(client->GetCurrentPadding(&padding), "Reading Windows playback buffer occupancy");
          count -= std::min(count, padding);
        }
        fill(count);
        lastEvent = GetTickCount64();
      }
      const auto now = GetTickCount64();
      if (started && now - lastEvent > 2000)
        check(HRESULT_FROM_WIN32(ERROR_TIMEOUT), "Timed out waiting for the Windows playback device");
      if (now - lastMessage > 5000)
        check(HRESULT_FROM_WIN32(ERROR_TIMEOUT), "Timed out waiting for PCM from the player");
    }
  }
};

int stream() {
  Command open;
  if (!receive(open) || open.header.value("type", "") != "open") throw std::runtime_error("Windows audio output requires an open request");
  const auto rate = open.header.at("sampleRate").get<unsigned>();
  const auto id = open.header.at("deviceId").get<std::string>();
  if (rate < 8000 || rate > 384000 || id.size() > 1024) throw std::runtime_error("Invalid Windows audio output options");
  Input input;
  Output output(id, rate, open.header.value("exclusive", true));
  input.start();
  output.run(input);
  return 0;
}
}

int wmain(int argc, wchar_t** argv) {
  _setmode(_fileno(stdin), _O_BINARY);
  _setmode(_fileno(stdout), _O_BINARY);
  const auto result = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
  int exitCode = 1;
  try {
    check(result, "Initializing Windows audio COM");
    if (argc == 2 && std::wstring(argv[1]) == L"--list") {
      send({ { "type", "devices" }, { "devices", listDevices() } });
      exitCode = 0;
    } else if (argc == 2 && std::wstring(argv[1]) == L"--stream") {
      exitCode = stream();
    } else { throw std::runtime_error("Unknown Windows audio output mode"); }
  } catch (const SoundError& error) {
    try { send({ { "type", "error" }, { "code", errorCode(error.status) }, { "message", error.what() },
                 { "hresult", static_cast<uint32_t>(error.status) } }); } catch (...) {}
  } catch (const std::exception& error) {
    try { send({ { "type", "error" }, { "code", "OUTPUT_FAILED" }, { "message", error.what() } }); } catch (...) {}
  }
  if (SUCCEEDED(result)) CoUninitialize();
  return exitCode;
}
