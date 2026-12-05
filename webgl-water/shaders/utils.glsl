const float IOR_AIR = 1.0;
const float IOR_WATER = 1.333;

const vec3 abovewaterColor = vec3(0.25, 1.0, 1.25);
const vec3 underwaterColor = vec3(0.4, 0.9, 1.0);

const float poolHeight = POOL_DEPTH;
const vec2 poolHalf = vec2(POOL_HX, POOL_HZ);       /* half width (x), half length (z) */
const vec3 poolMin = vec3(-POOL_HX, -POOL_DEPTH, -POOL_HZ);
const vec3 poolMax = vec3(POOL_HX, 2.0, POOL_HZ);
const float rimHeight = POOL_RIM;

uniform vec3 light;
uniform sampler2D tiles;
uniform sampler2D causticTex;
uniform sampler2D water;
uniform vec3 botPos;      /* vehicle centre, for its soft shadow */
uniform float botRadius;  /* 0 when no vehicle is loaded */


/* pool xz -> water simulation texture */
vec2 poolUv(vec2 xz) { return xz / poolHalf * 0.5 + 0.5; }

/* the light ray through a point, traced back up to the surface, -> caustics texture */
vec2 causticUv(vec3 p, vec3 refractedLight) {
  return 0.75 * ((p.xz - p.y * refractedLight.xz / refractedLight.y) / poolHalf) * 0.5 + 0.5;
}

vec2 intersectCube(vec3 origin, vec3 ray, vec3 cubeMin, vec3 cubeMax) {
  vec3 tMin = (cubeMin - origin) / ray;
  vec3 tMax = (cubeMax - origin) / ray;
  vec3 t1 = min(tMin, tMax);
  vec3 t2 = max(tMin, tMax);
  float tNear = max(max(t1.x, t1.y), t1.z);
  float tFar = min(min(t2.x, t2.y), t2.z);
  return vec2(tNear, tFar);
}


/* soft shadow of the vehicle along the refracted sunlight (1 = lit) */
float botShadow(vec3 point, vec3 lightDir) {
  if (botRadius <= 0.0) return 1.0;
  vec3 toBot = botPos - point;
  float along = dot(toBot, lightDir);
  if (along <= 0.0) return 1.0;
  float dist = length(toBot - lightDir * along);
  /* penumbra widens with distance from the vehicle */
  float soft = botRadius * (0.35 + along * 0.6);
  return mix(0.35, 1.0, smoothstep(botRadius * 0.55, botRadius * 0.55 + soft, dist));
}


vec3 getWallColor(vec3 point) {
  float scale = 0.5;

  vec3 wallColor;
  vec3 normal;
  /* one tile texture per TILE_SIZE units */
  if (abs(point.x) > POOL_HX - 0.001) {
    wallColor = texture2D(tiles, point.yz / TILE_SIZE + vec2(1.0, 0.5)).rgb;
    normal = vec3(-sign(point.x), 0.0, 0.0);
  } else if (abs(point.z) > POOL_HZ - 0.001) {
    wallColor = texture2D(tiles, point.yx / TILE_SIZE + vec2(1.0, 0.5)).rgb;
    normal = vec3(0.0, 0.0, -sign(point.z));
  } else {
    wallColor = texture2D(tiles, point.xz / TILE_SIZE + 0.5).rgb;
    normal = vec3(0.0, 1.0, 0.0);
  }

  scale /= length(point / vec3(POOL_HX, POOL_DEPTH, POOL_HZ)); /* pool ambient occlusion */

  /* caustics */
  vec3 refractedLight = -refract(-light, vec3(0.0, 1.0, 0.0), IOR_AIR / IOR_WATER);
  float diffuse = max(0.0, dot(refractedLight, normal));
  vec4 info = texture2D(water, poolUv(point.xz));
  if (point.y < info.r) {
    vec4 caustic = texture2D(causticTex, causticUv(point, refractedLight));
    float shadow = botShadow(point, refractedLight);
    scale += diffuse * caustic.r * 2.0 * caustic.g * shadow;
    scale *= mix(0.8, 1.0, shadow);
  } else {
    /* shadow for the rim of the pool */
    vec2 t = intersectCube(point, refractedLight, poolMin, poolMax);
    diffuse *= 1.0 / (1.0 + exp(-200.0 / (1.0 + 10.0 * (t.y - t.x)) * (point.y + refractedLight.y * t.y - rimHeight)));

    scale += diffuse * 0.5;
  }

  return wallColor * scale;
}
