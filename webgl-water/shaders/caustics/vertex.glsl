precision highp float;
precision highp int;

varying vec3 oldPos;
varying vec3 newPos;
varying vec3 ray;
attribute vec3 position;

#include <utils>


/* project the ray onto the plane */
vec3 project(vec3 origin, vec3 ray, vec3 refractedLight) {
  vec2 tcube = intersectCube(origin, ray, poolMin, poolMax);
  origin += ray * tcube.y;
  float tplane = (-origin.y - poolHeight) / refractedLight.y;

  return origin + refractedLight * tplane;
}


void main() {
  vec4 info = texture2D(water, position.xy * 0.5 + 0.5);
  info.ba *= 0.5;
  vec3 normal = vec3(info.b, sqrt(1.0 - dot(info.ba, info.ba)), info.a);

  /* project the vertices along the refracted vertex ray */
  vec3 refractedLight = refract(-light, vec3(0.0, 1.0, 0.0), IOR_AIR / IOR_WATER);
  ray = refract(-light, normal, IOR_AIR / IOR_WATER);
  vec3 p0 = position.xzy;
  p0.xz *= poolHalf;
  oldPos = project(p0, refractedLight, refractedLight);
  newPos = project(p0 + vec3(0.0, info.r, 0.0), ray, refractedLight);

  /* same mapping as causticUv(), in clip space */
  gl_Position = vec4(0.75 * ((newPos.xz - newPos.y * refractedLight.xz / refractedLight.y) / poolHalf), 0.0, 1.0);
}
