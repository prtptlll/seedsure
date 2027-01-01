// Run: node --test src/parsePacket.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parsePacket, normDate } from './parsePacket.ts'

test('parses an English packet label', () => {
  const p = parsePacket(`DemoSeeds Pvt Ltd\nCrop: Cotton\nVariety: DS-Bt 101\nLot No: a17-0423\nDate of Packing: 12/04/2026\nValid Upto: 11/04/2027\nNet Qty: 450 g\nMRP: Rs 1,864`)
  assert.deepEqual(p, {
    batch_id: 'A17-0423', pack_date: '2026-04-12', expiry_date: '2027-04-11', variety: 'DS-Bt 101', crop: 'Cotton',
    quantity: '450 g', price: '1864', company: 'DemoSeeds Pvt Ltd', product: 'Cotton',
  })
})

test('parses Marathi labels and keeps missing fields empty', () => {
  const p = parsePacket('लॉट क्र: FX-DEMO-01\nपीक: कापूस')
  assert.equal(p.batch_id, 'FX-DEMO-01')
  assert.equal(p.crop, 'कापूस')
  assert.equal(p.pack_date, undefined)
})

test('date normalisation', () => {
  assert.equal(normDate('5.6.26'), '2026-06-05')
  assert.equal(normDate('2026-6-5'), '2026-06-05')
})
