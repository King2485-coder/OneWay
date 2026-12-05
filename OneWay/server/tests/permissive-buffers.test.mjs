import test from 'node:test';
import assert from 'node:assert/strict';
import Queue from '../vendor/permissive-buffers/index.cjs';
test('queue handles fragmented reads, boundary scans, and consuming a prefix', () => {
  const q=Queue([Buffer.from('ab'),Buffer.from('cde'),Buffer.from('f')]);
  assert.equal(q.length,6);assert.equal(q.indexOf(Buffer.from('bc')),1);
  assert.equal(q.slice(1,5).toString(),'bcde');
  assert.equal(q.splice(0,3).slice().toString(),'abc');
  assert.equal(q.length,3);assert.equal(q.slice().toString(),'def');
  q.push(Buffer.from('ghi'));assert.equal(q.indexOf('fg'),2);
  assert.equal(q.splice(2,2).slice().toString(),'fg');
  assert.equal(q.slice().toString(),'dehi');
  assert.equal(q.splice(0,100).length,4);assert.equal(q.length,0);
  q.push(Buffer.alloc(0),Buffer.from('z'));assert.equal(q.splice(0,1).slice().toString(),'z');
  assert.equal(q.length,0);assert.throws(()=>q.push('bad'),TypeError);
});
// Historical queue implementation retained for provenance; ExcelJS and its
// unzipper/binary chain are no longer production dependencies.
