import test from 'node:test';
import assert from 'node:assert/strict';
import Queue from '../vendor/permissive-buffers/index.cjs';
import binary from 'binary';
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
test('actual binary consumer decodes fragmented numbers and a cross-chunk delimiter', async () => {
  await new Promise((resolve,reject) => {
    const stream=binary().word16bu('tag').scan('label','!').word32lu('number').tap(function(values) {
      try {assert.equal(values.tag,0x1234);assert.equal(values.label.toString(),'OneWay');assert.equal(values.number,0x01020304);resolve();}
      catch(error){reject(error);}
    });
    for(const chunk of [Buffer.from([0x12]),Buffer.from([0x34,79,110]),Buffer.from('eWa'),Buffer.from([121,33,4]),Buffer.from([3,2,1])]) stream.write(chunk);
    stream.end();
  });
});

// Exercise ExcelJS's streaming reader, which actually uses unzipper/binary.
// The buffered xlsx.load path uses another ZIP reader and would miss this risk.
test('ExcelJS streaming XLSX reader consumes a fragmented workbook through the replacement', {timeout:15000}, async () => {
  const {default:ExcelJS}=await import('exceljs');
  const {Readable}=await import('node:stream');
  const workbook=new ExcelJS.Workbook(),sheet=workbook.addWorksheet('OneWay');
  sheet.addRow(['Name','Count']);sheet.addRow(['Unicode ✓',42]);sheet.addRow(['Empty tail',0]);
  const encoded=Buffer.from(await workbook.xlsx.writeBuffer());
  const chunks=[];for(let offset=0;offset<encoded.length;offset+=37)chunks.push(encoded.subarray(offset,offset+37));
  const reader=new ExcelJS.stream.xlsx.WorkbookReader(Readable.from(chunks),{sharedStrings:'cache',hyperlinks:'ignore',styles:'cache',worksheets:'emit'});
  const rows=[];for await(const worksheet of reader)for await(const row of worksheet)rows.push(row.values.slice(1));
  assert.deepEqual(rows,[['Name','Count'],['Unicode ✓',42],['Empty tail',0]]);
});
