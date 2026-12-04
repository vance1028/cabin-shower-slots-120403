import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const bytes = name => readFile(new URL('../' + name, import.meta.url))
test('资料保留设备差异和台架记录', async () => {
  const d = JSON.parse(await bytes('data/inputs.json'))
  assert(d.counters[0].reading>d.counters[1].reading)
  assert.equal(d.counters[0].boot,d.counters[1].boot)
  assert.notEqual(d.counters[1].boot,d.counters[2].boot)
  assert(d.counters[1].receiveAt>d.door[2].at)
  assert(d.bookings[1].window[1]>d.bookings[2].window[0])
  assert(d.bookings.reduce((n,b)=>n+b.minimumMl,0)>d.plant.tankMl)
})
