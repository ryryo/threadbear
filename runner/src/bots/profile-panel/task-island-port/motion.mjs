// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fei2411 and the DS Bot contributors.
// Extracted/adapted from ds-bot/src/client/motion.js at d104d9ca18d69a35460f14e15dff4d553181433a.
// See third_party/dsbot/LICENSE and third_party/dsbot/NOTICE.

import { useEffect, useLayoutEffect, useRef } from 'react'

export const effectsTier = () => {
  const tier = typeof document === 'undefined' ? undefined : (document.body?.dataset?.btEffects || document.documentElement?.dataset?.btEffects)
  return tier === 'reduced' || tier === 'off' ? tier : 'full'
}
export const reducedMotion = () => effectsTier() === 'off' || (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true)
export const reducedEffects = () => effectsTier() !== 'full' || (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true)
// A damped spring (mass 1) sampled into a CSS linear() easing, for WAAPI glides
// and CSS transitions alike.
export function springEasing(stiffness, damping) {
  const w0 = Math.sqrt(stiffness)
  const zeta = damping / (2 * w0)
  const at = (t) => {
    if (zeta >= 1) return 1 - (1 + w0 * t) * Math.exp(-w0 * t)
    const wd = w0 * Math.sqrt(1 - zeta * zeta)
    return 1 - Math.exp(-zeta * w0 * t) * (Math.cos(wd * t) + (zeta * w0 / wd) * Math.sin(wd * t))
  }
  let end = 0.05
  while (end < 2 && Math.abs(1 - at(end)) > 0.001) end += 0.01
  const points = Array.from({ length: 25 }, (_, index) => (index === 24 ? 1 : at(end * index / 24)).toFixed(4))
  // `progress(ms)` is the same curve for a glide a script drives frame by frame, one
  // that follows a target moving as it goes; it reads 1 once `duration` has passed.
  const duration = Math.round(end * 1000)
  const progress = ms => (ms >= duration ? 1 : ms <= 0 ? 0 : at(ms / 1000))
  return { duration, easing: `linear(${points.join(',')})`, stiffness, damping, progress }
}

// The capsule's two springs: a gentle one (ω=20, ζ=0.78) reshapes surfaces, a
// tighter one (ω=30, ζ=0.8) answers the press.
export const SPRING_SHAPE = springEasing(400, 31.2)
export const SPRING_TAP = springEasing(900, 48)
export const spring = (curve, ...properties) => properties.map(property => `${property} ${curve.duration}ms ${curve.easing}`).join(',')

// `box` changes height on SPRING_SHAPE when a change of `key` changes its content, so
// a surface reshapes around what it holds instead of jumping. A change that comes
// mid-morph starts from the height on screen. The box clips its content meanwhile.
// The resting height comes from a ResizeObserver: reading it on every render would lay
// out the page once per render, the panel's whole first frame when it opens.
export function useMorph(box, key, { width: morphWidth = false, curve = SPRING_SHAPE } = {}) {
  const last = useRef({ key, height: null, width: null, node: null, observer: null })
  useLayoutEffect(() => {
    const node = box.current
    const state = last.current
    if (node !== state.node) {
      state.observer?.disconnect()
      Object.assign(state, {
        key,
        height: node ? node.offsetHeight : null,
        width: node ? node.offsetWidth : null,
        node,
        observer: null,
      })
      if (!node || typeof ResizeObserver !== 'function') return
      state.observer = new ResizeObserver(([entry]) => {
        if (node.dataset.morph === undefined) {
          state.height = entry.borderBoxSize?.[0]?.blockSize ?? node.offsetHeight
          state.width = entry.borderBoxSize?.[0]?.inlineSize ?? node.offsetWidth
        }
      })
      state.observer.observe(node)
      return
    }
    if (!node || key === state.key) return
    const running = node.getAnimations().filter(animation => animation.id === 'bt-morph')
    const fromH = running.length ? node.offsetHeight : state.height
    const fromW = running.length ? node.offsetWidth : state.width
    for (const animation of running) animation.cancel()
    delete node.dataset.morph
    const toH = node.offsetHeight
    const toW = node.offsetWidth
    Object.assign(state, { key, height: toH, width: toW })
    const dh = fromH !== null && Math.abs(fromH - toH) >= 1
    const dw = morphWidth && fromW !== null && Math.abs(fromW - toW) >= 1
    if ((!dh && !dw) || reducedEffects()) return
    const start = {}
    const end = {}
    if (dh) { start.height = `${fromH}px`; end.height = `${toH}px` }
    if (dw) { start.width = `${fromW}px`; end.width = `${toW}px` }
    node.dataset.morph = ''
    const animation = node.animate([start, end], { duration: curve.duration, easing: curve.easing, id: 'bt-morph' })
    animation.onfinish = () => { delete node.dataset.morph }
    animation.oncancel = () => { if (!node.getAnimations().some(other => other.id === 'bt-morph' && other !== animation)) delete node.dataset.morph }
  })
  useEffect(() => () => last.current.observer?.disconnect(), [])
}
