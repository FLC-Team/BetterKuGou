#pragma once

#include <nlohmann/json.hpp>
#include <cstdint>
#include <memory>
#include <string>

namespace bk {

enum class BuiltinKind { equalizer, reverb, delay };
BuiltinKind builtinKind(const std::string& name);

class BuiltinEffect {
public:
  struct Parameters;

  BuiltinEffect(BuiltinKind kind, double sampleRate, const nlohmann::json& values);
  ~BuiltinEffect();

  const BuiltinKind kind;

  // Parse and derive coefficients on the control thread without holding the audio lock.
  std::shared_ptr<const Parameters> compile(const nlohmann::json& values) const;
  void update(const std::shared_ptr<const Parameters>& parameters);
  void reset();
  void process(float* pcm, int frames, bool bypassed);
  uint32_t tailSamples() const;

private:
  struct Dsp;
  std::unique_ptr<Dsp> dsp;
  double sampleRate;
};

}
