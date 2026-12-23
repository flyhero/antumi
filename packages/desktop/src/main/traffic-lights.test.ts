import { describe, expect, it } from 'vitest'
import { trafficLights } from './traffic-lights'

describe('the traffic lights', () => {
  it('sit in the middle of either title bar', () => {
    expect(trafficLights(false, 1)).toEqual({ x: 20, y: 19 })
    expect(trafficLights(true, 1)).toEqual({ x: 20, y: 13 })
  })

  it('follow the row as the page zooms, and stay in the window', () => {
    expect(trafficLights(false, 1.2 ** -1.5)).toEqual({ x: 20, y: 13 })
    expect(trafficLights(false, 1.2 ** 2)).toEqual({ x: 20, y: 30 })
    expect(trafficLights(true, 0.25).y).toBe(0)
  })
})
