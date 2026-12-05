// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
// Original implementation from binary 0.3.0's call-site contract. No code from
// the unknown-license buffers package is included. Node's Buffer implements
// byte copying/search; this package only manages the queue and byte ranges.
'use strict';
function BufferQueue(initial = []) {
  if (!(this instanceof BufferQueue)) return new BufferQueue(initial);
  this.parts = [];
  this.length = 0;
  for (const item of initial) this.push(item);
}
BufferQueue.prototype.push = function (...items) {
  for (const item of items) {
    if (!Buffer.isBuffer(item)) throw new TypeError('Expected Buffer');
    this.parts.push(item); this.length += item.length;
  }
  return this.length;
};
BufferQueue.prototype.slice = function (start = 0, end = this.length) {
  const normalize = value => value < 0 ? Math.max(0,this.length+Math.trunc(value)) : Math.min(this.length,Math.trunc(value));
  start=normalize(start);end=Math.max(start,normalize(end));
  const result=Buffer.alloc(end-start);let offset=0,written=0;
  for(const part of this.parts) {
    const left=Math.max(0,start-offset),right=Math.min(part.length,end-offset);
    if(right>left) written+=part.copy(result,written,left,right);
    offset+=part.length;if(offset>=end)break;
  }
  return result;
};
BufferQueue.prototype.splice = function (start, count = this.length - start) {
  if (!Number.isInteger(start)||!Number.isInteger(count)||start<0||count<0||start>this.length) throw new RangeError('Invalid byte range');
  const end=Math.min(this.length,start+count);
  const removed=new BufferQueue([this.slice(start,end)]);
  if(start===0) {
    let remaining=end;
    while(this.parts.length&&remaining>=this.parts[0].length) remaining-=this.parts.shift().length;
    if(remaining) this.parts[0]=this.parts[0].subarray(remaining);
  } else {
    this.parts=[this.slice(0,start),this.slice(end)];
  }
  this.length-=end-start;
  return removed;
};
BufferQueue.prototype.indexOf = function (value, offset = 0) {
  // binary's scanner may search across separate incoming chunks.
  return this.slice().indexOf(value,offset);
};
module.exports=BufferQueue;
