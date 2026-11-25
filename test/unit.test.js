const test = require('node:test');
const assert = require('node:assert');
const { pinCandidate, pinSignal } = require('../src/ice');
const c = (ip, type = 'host', proto = 'udp') => `candidate:1 1 ${proto} 2122 ${ip} 50000 typ ${type} raddr 192.168.1.9 rport 4`;
test('keeps only the session address', () => {
  assert.ok(pinCandidate(c('100.64.0.1'), '100.64.0.1'));
  for (const ip of ['192.168.1.5', '8.8.8.8', '2001:db8::1', 'evil.example']) assert.equal(pinCandidate(c(ip), '100.64.0.1'), null);
  assert.equal(pinCandidate(c('100.64.0.1', 'srflx'), '100.64.0.1'), null);
  assert.equal(pinCandidate(c('100.64.0.1', 'host', 'tcp'), '100.64.0.1'), null);
});
test('mDNS names are never looked up; related addresses are stripped', () => {
  const out = pinCandidate(c('abc.local'), '100.64.0.1');
  assert.match(out, / 100\.64\.0\.1 50000 /);
  assert.doesNotMatch(out, /local|192\.168/);
});
test('SDP is scrubbed', () => {
  const m = pinSignal({ t: 'offer', sdp: `c=IN IP4 203.0.113.9\r\na=${c('192.168.1.5')}\r\na=${c('100.64.0.1')}\r\n` }, '100.64.0.1');
  assert.doesNotMatch(m.sdp, /192\.168|203\.0/);
  assert.match(m.sdp, /100\.64\.0\.1/);
});
