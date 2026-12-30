/**
 * WebGL2 GLSL 300 es 着色器集合（对齐 vendor/psd2live/targets/web/p2l.js 预乘 Alpha 合成规则）。
 *
 * 所有贴图按预乘 Alpha 上传；普通 + OVER、ADD_PREMULTIPLIED、MULTIPLY_PREMULTIPLIED 走硬件混合，
 * 其余颜色/透明度组合通过 copyTexSubImage2D 拷贝下方像素到 destination 纹理并在着色器内完成合成。
 */

export const MESH_VS = `#version 300 es
layout(location = 0) in vec2 aPos;
layout(location = 1) in vec2 aUv;
uniform vec4 uView; // scaleX, scaleY, offsetX, offsetY
out vec2 vUv;
void main() {
  vUv = aUv;
  gl_Position = vec4(aPos * uView.xy + uView.zw, 0.0, 1.0);
}`;

export const QUAD_VS = `#version 300 es
layout(location = 0) in vec2 aPos;
void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const COMPOSITE_GLSL = `
uniform sampler2D uDestination;
uniform vec2 uTargetSize;
uniform int uColorBlend;
uniform int uAlphaBlend;

float l2dLum(vec3 c) { return dot(c, vec3(0.3, 0.59, 0.11)); }

vec3 l2dClipColor(vec3 c) {
  float l = l2dLum(c);
  float n = min(c.r, min(c.g, c.b));
  float x = max(c.r, max(c.g, c.b));
  if (n < 0.0) c = l + (c - l) * l / (l - n);
  if (x > 1.0) c = l + (c - l) * (1.0 - l) / (x - l);
  return c;
}

vec3 l2dSetLum(vec3 c, float l) { return l2dClipColor(c + (l - l2dLum(c))); }

float l2dSat(vec3 c) { return max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b)); }

vec3 l2dSetSat(vec3 c, float s) {
  float lo = min(c.r, min(c.g, c.b));
  float hi = max(c.r, max(c.g, c.b));
  return hi > lo ? (c - lo) * s / (hi - lo) : vec3(0.0);
}

float l2dHardLight(float b, float s) {
  if (s <= 0.5) return b * 2.0 * s;
  float t = 2.0 * s - 1.0;
  return b + t - b * t;
}

float l2dSoftLightD(float b) {
  return b <= 0.25 ? ((16.0 * b - 12.0) * b + 4.0) * b : sqrt(b);
}

float l2dSeparable(float b, float s) {
  if (uColorBlend == 1 || uColorBlend == 3 || uColorBlend == 4) return min(1.0, b + s);
  if (uColorBlend == 2 || uColorBlend == 6) return b * s;
  if (uColorBlend == 5) return min(b, s);
  if (uColorBlend == 7) return b >= 1.0 ? 1.0 : (s <= 0.0 ? 0.0 : 1.0 - min(1.0, (1.0 - b) / s));
  if (uColorBlend == 8) return max(0.0, b + s - 1.0);
  if (uColorBlend == 9) return max(b, s);
  if (uColorBlend == 10) return b + s - b * s;
  if (uColorBlend == 11) return b <= 0.0 ? 0.0 : (s >= 1.0 ? 1.0 : min(1.0, b / (1.0 - s)));
  if (uColorBlend == 12) return l2dHardLight(s, b);
  if (uColorBlend == 13) return s <= 0.5 ? b - (1.0 - 2.0 * s) * b * (1.0 - b) : b + (2.0 * s - 1.0) * (l2dSoftLightD(b) - b);
  if (uColorBlend == 14) return l2dHardLight(b, s);
  if (uColorBlend == 15) return clamp(b + 2.0 * s - 1.0, 0.0, 1.0);
  return s;
}

vec3 l2dBlendColor(vec3 b, vec3 s) {
  if (uColorBlend == 16) return l2dSetLum(l2dSetSat(s, l2dSat(b)), l2dLum(b));
  if (uColorBlend == 17) return l2dSetLum(s, l2dLum(b));
  return vec3(l2dSeparable(b.r, s.r), l2dSeparable(b.g, s.g), l2dSeparable(b.b, s.b));
}

vec4 l2dComposite(vec4 s) {
  vec4 d = texture(uDestination, gl_FragCoord.xy / uTargetSize);
  vec4 o;
  if (uColorBlend == 1) {
    o = vec4(s.rgb + d.rgb, d.a);
  } else if (uColorBlend == 2) {
    o = vec4(s.rgb * d.rgb + d.rgb * (1.0 - s.a), d.a);
  } else if (uColorBlend == 0 && uAlphaBlend == 0) {
    o = s + d * (1.0 - s.a);
  } else {
    float sa = s.a;
    float da = d.a;
    vec3 cs = sa > 0.0 ? clamp(s.rgb / sa, 0.0, 1.0) : vec3(0.0);
    vec3 cb = da > 0.0 ? clamp(d.rgb / da, 0.0, 1.0) : vec3(0.0);
    float p = uAlphaBlend == 3 ? min(sa, da) : (uAlphaBlend == 4 ? max(sa + da - 1.0, 0.0) : sa * da);
    float w = sa > 0.0 ? p / sa : 0.0;
    vec3 m = (1.0 - w) * cs + w * l2dBlendColor(cb, cs);
    float fa = 1.0;
    float fb = 1.0 - sa;
    if (uAlphaBlend == 1) fa = da;
    else if (uAlphaBlend == 2) fa = 0.0;
    else if (uAlphaBlend == 3) fb = (da <= 0.0 || sa >= da) ? 0.0 : 1.0 - sa / da;
    else if (uAlphaBlend == 4) fb = da <= 0.0 ? 0.0 : min(1.0, (1.0 - sa) / da);
    o = vec4(sa * fa * m + da * fb * cb, sa * fa + da * fb);
  }
  return clamp(o, 0.0, 1.0);
}
`;

export function buildMeshFs(composite: boolean): string {
  const header = `#version 300 es
precision highp float;
${composite ? COMPOSITE_GLSL : 'uniform vec2 uTargetSize;'}
uniform sampler2D uTex;
uniform sampler2D uMaskTex;
uniform int uMaskMode; // 0=无遮罩, 1=正向软遮罩, -1=反向软遮罩
uniform vec3 uMultiply;
uniform vec3 uScreen;
uniform float uOpacity;
uniform float uMaskThreshold;
uniform vec4 uFlatColor; // a > 0 时绘制纯色 Ghost 剪影
in vec2 vUv;
out vec4 outColor;
void main() {
  // 单源图层模式支持 outerMargin 外扩缓冲与擦边缩框，越界 UV 直接输出透明避免 CLAMP_TO_EDGE 拉丝。
  vec4 c = (vUv.x < 0.0 || vUv.x > 1.0 || vUv.y < 0.0 || vUv.y > 1.0)
    ? vec4(0.0)
    : texture(uTex, vUv);
  if (uMaskThreshold > 0.0) {
    if (c.a < uMaskThreshold) discard;
    outColor = vec4(0.0);
    return;
  }
  if (uFlatColor.a > 0.0) {
    float a = c.a * uOpacity * uFlatColor.a;
    outColor = vec4(uFlatColor.rgb * a, a);
    return;
  }
  c.rgb *= uMultiply;
  c.rgb += uScreen * c.a - c.rgb * uScreen;
  c *= uOpacity;
  if (uMaskMode != 0) {
    float mA = texture(uMaskTex, gl_FragCoord.xy / uTargetSize).a;
    float cov = uMaskMode < 0 ? (1.0 - mA) : mA;
    c *= clamp(cov, 0.0, 1.0);
  }
  outColor = ${composite ? 'l2dComposite(c)' : 'c'};
}`;
  return header;
}

export function buildGroupFs(composite: boolean): string {
  return `#version 300 es
precision highp float;
${composite ? COMPOSITE_GLSL : 'uniform vec2 uTargetSize;'}
uniform sampler2D uLayer;
uniform sampler2D uMaskTex;
uniform int uMaskMode;
uniform vec2 uLayerSize;
uniform vec3 uMultiply;
uniform vec3 uScreen;
uniform float uOpacity;
out vec4 outColor;
void main() {
  vec4 l = texture(uLayer, gl_FragCoord.xy / uLayerSize) * uOpacity;
  vec3 c = l.a > 0.0 ? clamp(l.rgb / l.a, 0.0, 1.0) : vec3(0.0);
  c *= uMultiply;
  c = c + uScreen - c * uScreen;
  vec4 s = vec4(c * l.a, l.a);
  if (uMaskMode != 0) {
    float mA = texture(uMaskTex, gl_FragCoord.xy / uTargetSize).a;
    float cov = uMaskMode < 0 ? (1.0 - mA) : mA;
    s *= clamp(cov, 0.0, 1.0);
  }
  outColor = ${composite ? 'l2dComposite(s)' : 's'};
}`;
}
