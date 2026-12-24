#pragma once

#include <nlohmann/json.hpp>
#include <cstdint>
#include <functional>
#include <memory>
#include <string>

namespace bk {

class BuiltinSpectrum {
public:
  explicit BuiltinSpectrum(std::function<void(nlohmann::json)> emit);
  ~BuiltinSpectrum();

  // Selection, input and reset are serialized by the host chain lock.
  void select(std::string instanceId, uint64_t subscriptionId);
  bool selected(const std::string& instanceId) const;
  void configure(double sampleRate);
  void reset();
  void before(const float* pcm, int frames, uint64_t generation);
  void after(const float* pcm, int frames);
  void stop();

private:
  struct State;
  std::unique_ptr<State> state;
};

}
