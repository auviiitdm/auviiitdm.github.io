precision highp float;
precision highp int;

#include <utils>

uniform vec3 camPos;
uniform float fogDensity;
uniform vec3 fogColor;

varying vec3 pos;


void main() {
  gl_FragColor = vec4(getWallColor(pos), 1.0);

  vec4 info = texture2D(water, pos.xz * 0.5 + 0.5);

  if (pos.y < info.r) {
    gl_FragColor.rgb *= underwaterColor * 1.2;
  }

  /* underwater haze: far walls fade into the water colour */
  if (fogDensity > 0.0) {
    float d = length(pos - camPos);
    gl_FragColor.rgb = mix(gl_FragColor.rgb, fogColor, 1.0 - exp(-d * fogDensity));
  }
}
