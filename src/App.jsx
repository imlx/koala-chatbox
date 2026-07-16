import React, { useRef, useMemo, useEffect, Suspense, useState } from 'react'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { useGLTF } from '@react-three/drei'
import * as THREE from 'three'
import { clone as cloneSkeleton } from 'three/examples/jsm/utils/SkeletonUtils.js'
import { MeshSurfaceSampler } from 'three/examples/jsm/math/MeshSurfaceSampler.js'
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js'
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js'
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js'
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js'
import { dotMatrixShader } from './dotMatrixShader.js'

// ============================================================
// 常量
// ============================================================
const MODEL_URL = '/koala-peace-v2.glb'
const DRACO_URL = 'https://www.gstatic.com/draco/versioned/decoders/1.5.7/'
const PARTICLE_COUNT = 14000
const SCALE = 2.5
const MOUSE_RADIUS = 0.85
const MOUSE_FORCE = 0.014
const SPRING = 0.022
const DAMPING = 0.86
const DISPERSE_SPEED = 0.13
const DISPERSE_DAMPING = 0.985
const DISPERSE_DURATION = 0.8
const OPACITY_MAX = 0.95

// ============================================================
// 从 GLB 模型表面采样粒子位置
// ============================================================
function useSampledPositions() {
  const { scene } = useGLTF(MODEL_URL, DRACO_URL)
  return useMemo(() => {
    const cloned = cloneSkeleton(scene)
    const box = new THREE.Box3().setFromObject(cloned)
    const size = box.getSize(new THREE.Vector3())
    const maxDim = Math.max(size.x, size.y, size.z)
    if (maxDim > 0) cloned.scale.multiplyScalar(SCALE / maxDim)
    box.setFromObject(cloned)
    const center = box.getCenter(new THREE.Vector3())
    cloned.position.sub(center)
    cloned.position.y -= 0.2
    cloned.updateMatrixWorld(true)

    const meshes = []
    cloned.traverse((child) => {
      if (child instanceof THREE.Mesh && child.geometry) meshes.push(child)
    })

    const positions = new Float32Array(PARTICLE_COUNT * 3)
    if (meshes.length === 0) return positions

    const counts = meshes.map((m) => m.geometry.attributes.position.count)
    const total = counts.reduce((a, b) => a + b, 0) || 1
    const tmp = new THREE.Vector3()
    let idx = 0

    meshes.forEach((mesh, i) => {
      const n = i === meshes.length - 1
        ? PARTICLE_COUNT - idx
        : Math.floor(counts[i] / total * PARTICLE_COUNT)
      const sampler = new MeshSurfaceSampler(mesh).build()
      mesh.updateMatrixWorld(true)
      for (let j = 0; j < n && idx < PARTICLE_COUNT; j++) {
        sampler.sample(tmp)
        tmp.applyMatrix4(mesh.matrixWorld)
        positions[idx * 3] = tmp.x
        positions[idx * 3 + 1] = tmp.y
        positions[idx * 3 + 2] = tmp.z
        idx++
      }
    })
    return positions
  }, [scene])
}

// ============================================================
// 粒子组件
// ============================================================
function KoalaParticles({ dispersed }) {
  const sourcePositions = useSampledPositions()
  const pointsRef = useRef(null)
  const { gl, camera } = useThree()
  const dispersedRef = useRef(false)
  const disperseState = useRef({ started: false, t0: 0 })

  useEffect(() => { dispersedRef.current = dispersed }, [dispersed])

  const centroid = useMemo(() => {
    const c = new THREE.Vector3()
    const n = sourcePositions.length / 3
    for (let i = 0; i < sourcePositions.length; i += 3) {
      c.x += sourcePositions[i]
      c.y += sourcePositions[i + 1]
      c.z += sourcePositions[i + 2]
    }
    if (n > 0) c.divideScalar(n)
    return c
  }, [sourcePositions])

  const mouse = useRef({ ndcX: 0, ndcY: 0, active: false })
  const mouseWorld = useRef(new THREE.Vector3(9999, 9999, 0))

  const prefersReducedMotion = useMemo(
    () => typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches, []
  )

  const data = useMemo(() => ({
    positions: new Float32Array(sourcePositions),
    velocities: new Float32Array(sourcePositions.length),
  }), [sourcePositions])

  const geometry = useMemo(() => {
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(data.positions, 3))
    return geo
  }, [data])

  useEffect(() => () => geometry.dispose(), [geometry])

  useEffect(() => {
    const el = gl.domElement
    const onMove = (e) => {
      const rect = el.getBoundingClientRect()
      mouse.current.ndcX = ((e.clientX - rect.left) / rect.width) * 2 - 1
      mouse.current.ndcY = -((e.clientY - rect.top) / rect.height) * 2 + 1
      mouse.current.active = true
    }
    const onLeave = () => {
      mouse.current.active = false
      mouseWorld.current.set(9999, 9999, 0)
    }
    el.addEventListener('pointermove', onMove, { passive: true })
    el.addEventListener('pointerleave', onLeave)
    return () => {
      el.removeEventListener('pointermove', onMove)
      el.removeEventListener('pointerleave', onLeave)
    }
  }, [gl])

  const raycaster = useMemo(() => new THREE.Raycaster(), [])
  const ndc = useMemo(() => new THREE.Vector2(), [])
  const plane = useMemo(() => new THREE.Plane(new THREE.Vector3(0, 0, 1), 0), [])

  useFrame(({ clock }) => {
    const points = pointsRef.current
    if (!points) return
    const mat = points.material
    const pos = data.positions
    const vel = data.velocities

    if (dispersedRef.current) {
      points.position.y = 0
      if (!disperseState.current.started) {
        disperseState.current.started = true
        disperseState.current.t0 = clock.elapsedTime
        for (let i = 0; i < PARTICLE_COUNT; i++) {
          const s = i * 3
          const dx = pos[s] - centroid.x
          const dy = pos[s + 1] - centroid.y
          const dz = pos[s + 2] - centroid.z
          const len = Math.hypot(dx, dy, dz) || 1
          const speed = DISPERSE_SPEED * (0.6 + Math.random() * 0.8)
          vel[s] = dx / len * speed + (Math.random() - 0.5) * 0.04
          vel[s + 1] = dy / len * speed + (Math.random() - 0.5) * 0.04 + 0.03
          vel[s + 2] = dz / len * speed + (Math.random() - 0.5) * 0.04
        }
      }
      const elapsed = clock.elapsedTime - disperseState.current.t0
      mat.opacity = Math.max(0, OPACITY_MAX * (1 - elapsed / DISPERSE_DURATION))
      for (let i = 0; i < PARTICLE_COUNT; i++) {
        const s = i * 3
        pos[s] += vel[s]; pos[s + 1] += vel[s + 1]; pos[s + 2] += vel[s + 2]
        vel[s] *= DISPERSE_DAMPING; vel[s + 1] *= DISPERSE_DAMPING; vel[s + 2] *= DISPERSE_DAMPING
      }
      geometry.attributes.position.needsUpdate = true
      return
    }

    if (disperseState.current.started) {
      disperseState.current.started = false
      mat.opacity = OPACITY_MAX
    }
    points.position.y = Math.sin(clock.elapsedTime * 0.8) * 0.12
    if (prefersReducedMotion) return

    if (mouse.current.active) {
      ndc.set(mouse.current.ndcX, mouse.current.ndcY)
      raycaster.setFromCamera(ndc, camera)
      raycaster.ray.intersectPlane(plane, mouseWorld.current)
    }
    const mx = mouseWorld.current.x
    const my = mouseWorld.current.y - points.position.y
    const mouseActive = mouse.current.active

    for (let i = 0; i < PARTICLE_COUNT; i++) {
      const x = i * 3, y = x + 1, z = x + 2
      if (mouseActive) {
        const dx = pos[x] - mx, dy = pos[y] - my
        const dist = Math.sqrt(dx * dx + dy * dy)
        if (dist < MOUSE_RADIUS && dist > 0.001) {
          const force = 1 - dist / MOUSE_RADIUS
          const push = MOUSE_FORCE * force * force
          vel[x] += dx / dist * push
          vel[y] += dy / dist * push
        }
      }
      vel[x] += (sourcePositions[x] - pos[x]) * SPRING
      vel[y] += (sourcePositions[y] - pos[y]) * SPRING
      vel[z] += (sourcePositions[z] - pos[z]) * SPRING
      vel[x] *= DAMPING; vel[y] *= DAMPING; vel[z] *= DAMPING
      pos[x] += vel[x]; pos[y] += vel[y]; pos[z] += vel[z]
    }
    geometry.attributes.position.needsUpdate = true
  })

  return (
    <points ref={pointsRef} geometry={geometry}>
      <pointsMaterial color={0xffffff} size={0.032} sizeAttenuation transparent opacity={OPACITY_MAX} depthWrite={false} />
    </points>
  )
}

// ============================================================
// 后处理
// ============================================================
function PostProcessing() {
  const { gl, scene, camera, size } = useThree()
  const composerRef = useRef(null)
  const shaderPassRef = useRef(null)

  useEffect(() => {
    const rt = new THREE.WebGLRenderTarget(size.width, size.height, {
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat, type: THREE.UnsignedByteType,
    })
    const composer = new EffectComposer(gl, rt)
    composer.addPass(new RenderPass(scene, camera))
    const dotPass = new ShaderPass(dotMatrixShader(size.width, size.height))
    composer.addPass(dotPass)
    composer.addPass(new OutputPass())
    composer.setPixelRatio(gl.getPixelRatio())
    composer.setSize(size.width, size.height)
    composerRef.current = composer
    shaderPassRef.current = dotPass
    return () => {
      composer.dispose(); dotPass.dispose(); rt.dispose()
      composerRef.current = null; shaderPassRef.current = null
    }
  }, [gl, scene, camera, size.width, size.height])

  useEffect(() => {
    composerRef.current?.setPixelRatio(gl.getPixelRatio())
    composerRef.current?.setSize(size.width, size.height)
    const res = shaderPassRef.current?.uniforms?.uResolution?.value
    if (res instanceof THREE.Vector2) res.set(size.width, size.height)
  }, [gl, size.width, size.height])

  useFrame(({ clock }, state) => {
    const u = shaderPassRef.current?.uniforms
    if (u?.uTime) u.uTime.value = clock.elapsedTime
    composerRef.current?.render(state)
  }, 1)

  return null
}



// ============================================================
// 主组件 - 严格按源站 DOM 结构复刻
// ============================================================
const SUGGESTIONS = [
  { text: 'how do I run evals at scale?', icon: 'M230.91,172A8,8,0,0,1,228,182.91l-96,56a8,8,0,0,1-8.06,0l-96-56A8,8,0,0,1,36,169.09l92,53.65,92-53.65A8,8,0,0,1,230.91,172ZM220,121.09l-92,53.65L36,121.09A8,8,0,0,0,28,134.91l96,56a8,8,0,0,0,8.06,0l96-56A8,8,0,1,0,220,121.09ZM24,80a8,8,0,0,1,4-6.91l96-56a8,8,0,0,1,8.06,0l96,56a8,8,0,0,1,0,13.82l-96,56a8,8,0,0,1-8.06,0l-96-56A8,8,0,0,1,24,80Zm23.88,0L128,126.74,208.12,80,128,33.26Z' },
  { text: 'how do sandbox pools work?', icon: 'M223.68,66.15,135.68,18h0a15.88,15.88,0,0,0-15.36,0l-88,48.17a16,16,0,0,0-8.32,14v95.64a16,16,0,0,0,8.32,14l88,48.17a15.88,15.88,0,0,0,15.36,0l88-48.17a16,16,0,0,0,8.32-14V80.18A16,16,0,0,0,223.68,66.15ZM128,32h0l80.34,44L128,120,47.66,76ZM40,90l80,43.78v85.79L40,175.82Zm96,129.57V133.82L216,90v85.78Z' },
  { text: 'can I get verified data?', icon: 'M72,128a134.63,134.63,0,0,1-14.16,60.47,8,8,0,1,1-14.32-7.12A118.8,118.8,0,0,0,56,128,71.73,71.73,0,0,1,83,71.8,8,8,0,1,1,93,84.29,55.76,55.76,0,0,0,72,128Zm56-8a8,8,0,0,0-8,8,184.12,184.12,0,0,1-23,89.1,8,8,0,0,0,14,7.76A200.19,200.19,0,0,0,136,128,8,8,0,0,0,128,120Zm0-32a40,40,0,0,0-40,40,8,8,0,0,0,16,0,24,24,0,0,1,48,0,214.09,214.09,0,0,1-20.51,92A8,8,0,1,0,146,226.83,230,230,0,0,0,168,128,40,40,0,0,0,128,88Zm0-64A104.11,104.11,0,0,0,24,128a87.76,87.76,0,0,1-5,29.33,8,8,0,0,0,15.09,5.33A103.9,103.9,0,0,0,40,128a88,88,0,0,1,176,0,282.24,282.24,0,0,1-5.29,54.45,8,8,0,0,0,6.3,9.4,8.22,8.22,0,0,0,1.55.15,8,8,0,0,0,7.84-6.45A298.37,298.37,0,0,0,232,128,104.12,104.12,0,0,0,128,24ZM94.4,152.17A8,8,0,0,0,85,158.42a151,151,0,0,1-17.21,45.44,8,8,0,0,0,13.86,8,166.67,166.67,0,0,0,19-50.25A8,8,0,0,0,94.4,152.17ZM128,56a72.85,72.85,0,0,0-9,.56,8,8,0,0,0,2,15.87A56.08,56.08,0,0,1,184,128a252.12,252.12,0,0,1-1.92,31A8,8,0,0,0,189,168a8.39,8.39,0,0,0,1,.06,8,8,0,0,0,7.92-7,266.48,266.48,0,0,0,2-33A72.08,72.08,0,0,0,128,56Zm57.93,128.25a8,8,0,0,0-9.75,5.75c-1.46,5.69-3.15,11.4-5,17a8,8,0,0,0,5,10.13,7.88,7.88,0,0,0,2.55.42,8,8,0,0,0,7.58-5.46c2-5.92,3.79-12,5.35-18.05A8,8,0,0,0,185.94,184.26Z' },
]

export default function App() {
  // 状态 - 完全按源站 Jt() 复刻
  const [animIn, setAnimIn] = useState(false)
  const [askValue, setAskValue] = useState("how do I run evals at scale?")
  const [chatActive, setChatActive] = useState(false)
  const [isStreaming, setIsStreaming] = useState(false)
  const [messages, setMessages] = useState([])
  const msgIdRef = useRef(0)

  // 入场动画 - rAF -> rAF -> true
  useEffect(() => {
    const j = requestAnimationFrame(() => requestAnimationFrame(() => setAnimIn(true)))
    return () => cancelAnimationFrame(j)
  }, [])

  // S = 提交函数 (源站 Jt() 复刻)
  const S = (val) => {
    const N = val.trim()
    if (N) {
      setMessages(prev => [
        ...prev,
        { id: msgIdRef.current++, role: 'user', text: N },
        { id: msgIdRef.current++, role: 'assistant', text: '', streaming: true },
      ])
      setIsStreaming(true)
      setChatActive(true)
    }
  }

  // M = form onSubmit
  const M = (e) => {
    e.preventDefault()
    S(askValue)
  }

  // R = 恢复初始状态
  const R = () => {
    setMessages([])
    setIsStreaming(false)
    setChatActive(false)
    setAskValue("how do I run evals at scale?")
  }

  return (
    <div className="page">
      {/* Mesh Background (源站 #mesh-bg 复刻) */}
      <div id="mesh-bg">
        <div className="mesh-fallback" />
        <div className="mesh-glow" />
        <div className="mesh-grain" />
      </div>

      {/* Hero Fade 渐变蒙层 */}
      <div className="hero-fade" />
      <div className="hero-fade-top" />

      <div className="hero-screen-wrap">
        <div className="hero-screen-stage">
          {/* Mac Screen */}
          <div className="mac-screen-frame">
            <div className="mac-screen-inner">
              <div className="mac-screen-vignette" aria-hidden="true" />
              {/* 3D canvas - dispersed={chatActive} */}
              <div className={`canvas-container ${animIn ? "anim-in" : ""}`}>
                <Canvas
                  dpr={[1, 1.25]}
                  camera={{ position: [0, 1.5, 6], fov: 45, near: 0.1, far: 100 }}
                  gl={{ alpha: true, antialias: false, premultipliedAlpha: false }}
                  onCreated={({ gl }) => {
                    gl.setClearColor(0, 0)
                    gl.toneMapping = THREE.ACESFilmicToneMapping
                    gl.toneMappingExposure = 1.2
                  }}
                >
                  <Suspense fallback={null}>
                    <KoalaParticles dispersed={chatActive} />
                    <hemisphereLight args={[0x9fd7ff, 0x0a0a10, 0.4]} />
                  </Suspense>
                  <PostProcessing />
                </Canvas>
              </div>

              {/* hero-chat: active={chatActive} */}
              <div className={`hero-chat ${chatActive ? 'is-active' : ''}`} aria-live="polite">
                <div className="hero-chat-bar">
                  <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" fill="currentColor" viewBox="0 0 256 256" style={{ color: 'var(--brand)', filter: 'drop-shadow(0 0 6px rgba(159,215,255,0.45))', flexShrink: 0 }}>
                    <path d="M208,144a15.78,15.78,0,0,1-10.42,14.94L146,178l-19,51.62a15.92,15.92,0,0,1-29.88,0L78,178l-51.62-19a15.92,15.92,0,0,1,0-29.88L78,110l19-51.62a15.92,15.92,0,0,1,29.88,0L146,110l51.62,19A15.78,15.78,0,0,1,208,144ZM152,48h16V64a8,8,0,0,0,16,0V48h16a8,8,0,0,0,0-16H184V16a8,8,0,0,0-16,0V32H152a8,8,0,0,0,0,16Zm88,32h-8V72a8,8,0,0,0-16,0v8h-8a8,8,0,0,0,0,16h8v8a8,8,0,0,0,16,0V96h8a8,8,0,0,0,0-16Z" />
                  </svg>
                  <span className="hero-chat-title">cua ask me anything</span>
                  <button type="button" className="hero-chat-reset" onClick={R} aria-label="Reset" title="Reset">
                    <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" fill="currentColor" viewBox="0 0 256 256">
                      <path d="M224,128a96,96,0,0,1-94.71,96H128A95.38,95.38,0,0,1,62.1,197a8,8,0,0,1,11-11.81A78.84,78.84,0,0,0,128,208a80,80,0,1,0-77.7-99.06l23.59-7.63a4,4,0,0,1,5,5.16L64.73,142.07a4,4,0,0,1-6.72,1.38L28.51,113.84a4,4,0,0,1,1.86-6.62l21.93-7.1A96,96,0,0,1,224,128Z" />
                    </svg>
                  </button>
                </div>
                <div className="hero-chat-scroll">
                  {messages.map((msg) => (
                    msg.role === 'user' ? (
                      <div key={msg.id} className="hero-chat-cmd">
                        <span className="hero-chat-prompt">/ask</span>
                        <span>{msg.text}</span>
                      </div>
                    ) : (
                      <div key={msg.id} className="hero-chat-answer">
                        {msg.streaming && msg.text === '' ? (
                          <span className="hero-chat-thinking">
                            searching Cua docs<span className="hero-chat-dots" />
                          </span>
                        ) : (
                          <>
                            <span className="hero-chat-caret">{'>'}</span>
                            <div className="hero-chat-out hero-chat-markdown">
                              {msg.text}
                              {msg.streaming && <span className="hero-chat-cursor" />}
                            </div>
                          </>
                        )}
                      </div>
                    )
                  ))}
                </div>
                <form className={`hero-chat-input ${isStreaming ? 'is-thinking' : ''}`} onSubmit={M}>
                  <span className="hero-chat-input-prompt">/ask</span>
                  <input aria-label="Ask Cua" disabled={isStreaming} value={askValue} onChange={(e) => setAskValue(e.target.value)} placeholder="ask about evals, warm pools, verified data..." />
                </form>
              </div>
            </div>
          </div>

          {/* hero-screen-ask: chatActive 时加 is-chat-active 隐藏 */}
          <div className={`hero-screen-ask ${chatActive ? 'is-chat-active' : ''}`}>
            <form className={`hero-ask-form ${isStreaming ? 'is-thinking' : ''} ${animIn ? 'anim-in' : ''}`} onSubmit={M}>
              <span className="hero-ask-prompt">/ask</span>
              <input aria-label="Ask Cua" value={askValue} onChange={(e) => setAskValue(e.target.value)} placeholder="ask about evals, warm pools, verified data..." />
            </form>
            <div className={`hero-ask-suggestions ${animIn ? 'anim-in' : ''}`}>
              {SUGGESTIONS.map((s) => (
                <button key={s.text} type="button" onClick={() => S(s.text)}>
                  <svg xmlns="http://www.w3.org/2000/svg" fill="currentColor" viewBox="0 0 256 256">
                    <path d={s.icon} />
                  </svg>
                  {s.text}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}