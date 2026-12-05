#include <utils>

uniform mat4 projectionMatrix;
uniform mat4 modelViewMatrix;

attribute vec3 position;

varying vec3 pos;


void main() {
  pos = position.xyz;
  /* unit cube -> the pool: floor at -depth, walls up to the rim */
  pos.y = mix(rimHeight, -poolHeight, pos.y * 0.5 + 0.5);
  pos.xz *= poolHalf;

  gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
}
