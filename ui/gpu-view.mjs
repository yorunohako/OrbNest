// Instanced impostors. A quad encloses each sphere or finite cylinder;
// the fragment's ray intersection (also used by pickScene) determines depth.
const geometryVertex = `#version 300 es
precision highp float;
layout(location=0) in vec4 bounds;
layout(location=1) in vec4 startRadius;
layout(location=2) in vec4 axisLength;
layout(location=3) in vec4 tintKind;
layout(location=4) in vec3 endTint;
uniform vec2 size;
flat out vec4 origin, axis, tint;
flat out vec3 tail;
void main() {
  vec2 t = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  vec2 point = mix(bounds.xy, bounds.zw, t) / size;
  gl_Position = vec4(point * vec2(2., -2.) + vec2(-1., 1.), 0., 1.);
  origin = startRadius;
  axis = axisLength;
  tint = tintKind;
  tail = endTint;
}`

const geometryFragment = `#version 300 es
precision highp float;
uniform vec2 size, center;
uniform float invF, extent, gloss;
flat in vec4 origin, axis, tint;
flat in vec3 tail;
out vec4 pixel;
void main() {
  vec2 xy = vec2(gl_FragCoord.x, size.y - gl_FragCoord.y) - center;
  vec3 d = vec3(-xy * invF, 1.);
  vec3 o = vec3(xy, 0.) - origin.xyz;
  float slope = dot(d, axis.xyz);
  float along = dot(o, axis.xyz);
  d -= slope * axis.xyz;
  o -= along * axis.xyz;
  float dd = dot(d,d);
  if (dd < 1.e-10) discard;
  float closest = -dot(o,d)/dd;
  vec3 normal = o + d*closest;
  float radius = origin.w;
  float square = radius*radius - dot(normal,normal);
  if (square < 0.) discard;
  float z = closest + sqrt(square / dd);
  if (z*invF >= 1.) discard;
  along += z*slope;
  if (tint.w > .5 && (along < 0. || along > axis.w)) discard;
  if (tint.w > 1.5 && mod(floor(along/(3.*radius)),2.) > .5) discard;
  normal = (o + z*d)/radius;
  vec3 rgb = along > axis.w*.5 ? tail : tint.rgb;
  float diffuse = max(0.,dot(normal,vec3(-.44,-.56,.7)));
  float spec = gloss * pow(max(0.,dot(normal,vec3(-.24,-.3,.922))),36.) * 117.;
  float nz = max(0.,normal.z);
  float light = (.51 + .55*diffuse + .075*nz) * min(1., .56 + 1.03*nz);
  float rim = 1.-nz;
  pixel = vec4((light*rgb + spec + rim*rim*rim*21.)/255.,1.);
  gl_FragDepth = .5 - .5*z/extent;
}`

const screenVertex = `#version 300 es
void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  gl_Position = vec4(corner*2.-1.,0.,1.);
}`

// Contact occlusion and soft, screen-space directional shadows use the
// floating-point reconstruction of the same 24-bit depth buffer as visibility.
const screenFragment = `#version 300 es
precision highp float;
uniform highp sampler2D colorMap, depthMap;
uniform vec2 size;
uniform float radius, extent;
uniform bool ao, shadows;
out vec4 pixel;
float ahead(vec2 uv, vec2 delta, float base) {
  float d = texture(depthMap,uv+delta/size).r;
  return (base-d)*2.*extent;
}
void main() {
  vec2 uv = gl_FragCoord.xy / size;
  vec4 color = texture(colorMap,uv);
  vec2 offset = 1./size;
  vec4 sides = texture(colorMap,uv+vec2(offset.x,0.)) +
               texture(colorMap,uv-vec2(offset.x,0.)) +
               texture(colorMap,uv+vec2(0.,offset.y)) +
               texture(colorMap,uv-vec2(0.,offset.y));
  // A subpixel resolve on silhouettes, including the transparent side.
  // The default WebGL drawing buffer expects premultiplied colour.
  if (sides.a != 4.*color.a) color = .64*color + .09*sides;
  float base = texture(depthMap,uv).r;
  if (base >= 1.) { pixel = color; return; }
  float light = 1.;
  if (ao) {
    float blocked = 0.;
    for (int i=0; i<8; ++i) {
      float angle = float(i)*.785398163;
      vec2 ray = vec2(cos(angle),sin(angle));
      float h = ahead(uv,ray*radius,base)/radius;
      float farH = ahead(uv,ray*2.*radius,base)/radius;
      blocked += .64*smoothstep(.32,1.8,h) + .36*smoothstep(.8,3.6,farH);
    }
    light -= .044*blocked;
  }
  if (shadows) {
    vec2 dir = vec2(-.62,.7846);
    float blocked = 0.;
    // Three diverging rays around the key light produce a soft penumbra.
    for (int i=-1; i<=1; ++i) {
      vec2 ray = dir + float(i)*.15*vec2(dir.y,-dir.x);
      float shade = 0.;
      for (int k=1; k<=6; ++k) {
        float distancePx = float(k)*radius;
        float h = ahead(uv,ray*distancePx,base);
        shade = max(shade,smoothstep(.8,1.55,h/distancePx)*(1.-.07*float(k)));
      }
      blocked += shade;
    }
    light -= .087*blocked;
  }
  pixel = vec4(color.rgb*light,color.a);
}`

function program(gl,vertex,fragment) {
  const output = gl.createProgram()
  if (!output) throw Error('无法创建 WebGL 程序')
  try {
    for (const [type,source] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]]) {
      const shader = gl.createShader(type)
      if (!shader) throw Error('无法创建着色器')
      try {
        gl.shaderSource(shader,source)
        gl.compileShader(shader)
        if (!gl.getShaderParameter(shader,gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader))
        gl.attachShader(output,shader)
      } finally { gl.deleteShader(shader) }
    }
    gl.linkProgram(output)
    if (!gl.getProgramParameter(output,gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(output))
    return output
  } catch (error) {
    gl.deleteProgram(output)
    throw error
  }
}

function locations(gl,shader,names) {
  return Object.fromEntries(names.map(key => [key,gl.getUniformLocation(shader,key)]))
}

function targets(gl,width,height) {
  const fb = gl.createFramebuffer()
  if (!fb) throw Error('无法创建阴影缓冲')
  const textures = []
  function attach(attachment,internal,format,type) {
    const tex = gl.createTexture()
    if (!tex) throw Error('无法创建深度或颜色纹理')
    textures.push(tex)
    gl.bindTexture(gl.TEXTURE_2D,tex)
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE)
    gl.texImage2D(gl.TEXTURE_2D,0,internal,width,height,0,format,type,null)
    gl.framebufferTexture2D(gl.FRAMEBUFFER,attachment,gl.TEXTURE_2D,tex,0)
  }
  function destroy() {
    gl.deleteFramebuffer(fb)
    for (const tex of textures) gl.deleteTexture(tex)
  }
  try {
    gl.bindFramebuffer(gl.FRAMEBUFFER,fb)
    attach(gl.COLOR_ATTACHMENT0,gl.RGBA8,gl.RGBA,gl.UNSIGNED_BYTE)
    attach(gl.DEPTH_ATTACHMENT,gl.DEPTH_COMPONENT24,gl.DEPTH_COMPONENT,gl.UNSIGNED_INT)
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE)
      throw Error('无法使用深度纹理')
    return {fb,textures,width,height,destroy}
  } catch (error) {
    destroy()
    throw error
  } finally { gl.bindFramebuffer(gl.FRAMEBUFFER,null) }
}

const stride = 19
function upload(gl,buffer,shapes) {
  const data = new Float32Array(shapes.length*stride)
  for (let i=0;i<shapes.length;i++) {
    const g = shapes[i]
    data.set([g.x0,g.y0,g.x1,g.y1, g.u,g.v,g.z,g.r, g.qx,g.qy,g.qz,g.len,
      ...g.first,g.kind,...g.last],i*stride)
  }
  gl.bindBuffer(gl.ARRAY_BUFFER,buffer)
  gl.bufferData(gl.ARRAY_BUFFER,data,gl.DYNAMIC_DRAW)
}

export function createGPU(canvas,onEffectsError) {
  // The visible canvas is the annotation compositor. Keep this buffer for
  // selection-only redraws, without uploading/recomputing molecular geometry.
  const gl = canvas.getContext('webgl2',{alpha:true,depth:true,antialias:false,
    premultipliedAlpha:true,preserveDrawingBuffer:true})
  if (!gl || typeof gl.TRIANGLE_STRIP!=='number') return null
  const main = program(gl,geometryVertex,geometryFragment)
  const uniforms = locations(gl,main,['size','center','invF','extent','gloss'])
  const limit = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE),gl.getParameter(gl.MAX_RENDERBUFFER_SIZE))
  const vao = gl.createVertexArray(), buffer = gl.createBuffer()
  let post, effects, target
  function destroy() {
    target?.destroy()
    gl.deleteBuffer(buffer)
    gl.deleteVertexArray(vao)
    if (post) gl.deleteProgram(post)
    gl.deleteProgram(main)
  }
  if (!vao || !buffer) { destroy(); throw Error('无法创建 WebGL 几何缓冲') }
  gl.bindVertexArray(vao)
  gl.bindBuffer(gl.ARRAY_BUFFER,buffer)
  for (let i=0;i<5;i++) {
    gl.enableVertexAttribArray(i)
    gl.vertexAttribPointer(i,i===4 ? 3 : 4,gl.FLOAT,false,stride*4,i*16)
    gl.vertexAttribDivisor(i,1)
  }
  gl.bindVertexArray(null)

  function disableEffects(error) {
    target?.destroy()
    target = null
    if (post) gl.deleteProgram(post)
    post = null
    onEffectsError?.(error)
  }
  try {
    post = program(gl,screenVertex,screenFragment)
    effects = locations(gl,post,['size','radius','extent','ao','shadows','colorMap','depthMap'])
  } catch (error) { disableEffects(error) }

  function check() {
    const error = gl.getError()
    if (error!==gl.NO_ERROR || gl.isContextLost()) throw Error('WebGL 绘制失败 (' + error + ')')
  }
  function geometry({lens,extent,display,shapes},fb) {
    gl.bindFramebuffer(gl.FRAMEBUFFER,fb)
    gl.enable(gl.DEPTH_TEST)
    gl.clearColor(0,0,0,0)
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    if (!shapes.length) return
    gl.useProgram(main)
    gl.bindVertexArray(vao)
    gl.uniform2f(uniforms.size,lens.width,lens.height)
    gl.uniform2f(uniforms.center,lens.cx,lens.cy)
    gl.uniform1f(uniforms.invF,lens.invF)
    gl.uniform1f(uniforms.extent,extent)
    gl.uniform1f(uniforms.gloss,display.material==='gloss' ? 1 : 0)
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP,0,4,shapes.length)
    gl.bindVertexArray(null)
  }
  function compose({lens,extent,display}) {
    gl.bindFramebuffer(gl.FRAMEBUFFER,null)
    gl.disable(gl.DEPTH_TEST)
    gl.useProgram(post)
    target.textures.forEach((tex,i) => {
      gl.activeTexture(gl.TEXTURE0+i)
      gl.bindTexture(gl.TEXTURE_2D,tex)
    })
    gl.uniform1i(effects.colorMap,0)
    gl.uniform1i(effects.depthMap,1)
    gl.uniform2f(effects.size,lens.width,lens.height)
    gl.uniform1f(effects.radius,Math.max(2,lens.scale*.17))
    gl.uniform1f(effects.extent,extent)
    gl.uniform1i(effects.ao,Number(display.ao))
    gl.uniform1i(effects.shadows,Number(display.shadows))
    gl.drawArrays(gl.TRIANGLE_STRIP,0,4)
  }
  function paint(scene) {
    const {width,height} = scene.lens
    if (width>limit || height>limit) throw Error('画布超过 WebGL 大小限制')
    if (canvas.width!==width) canvas.width=width
    if (canvas.height!==height) canvas.height=height
    if (gl.drawingBufferWidth < width || gl.drawingBufferHeight < height)
      throw Error('WebGL 画布分配不足')
    gl.viewport(0,0,width,height)
    upload(gl,buffer,scene.shapes)
    if (post && scene.shapes.length) {
      try {
        if (!target || target.width!==width || target.height!==height) {
          target?.destroy()
          target = null
          target = targets(gl,width,height)
        }
        geometry(scene,target.fb)
        compose(scene)
        check()
        return
      } catch (error) {
        if (gl.isContextLost()) throw error
        gl.getError()
        disableEffects(error)
      }
    }
    geometry(scene,null)
    check()
  }
  return {paint,destroy,limit}
}
