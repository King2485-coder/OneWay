// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import ExcelJS from 'exceljs';
import {resultsWorkbook} from '../src/routes/adminPricing';

test('actual pricing XLSX export stays in memory without archive filesystem traversal',async()=>{
  const require=createRequire(import.meta.url);
  const Core=require('archiver/lib/core');
  const methods=['glob','directory','file'];
  const original=methods.map(name=>Core.prototype[name]);
  for(const name of methods)Core.prototype[name]=()=>{throw new Error('filesystem_archive_forbidden');};
  try{
    const workbook=await resultsWorkbook({completedAt:'2026-12-05T00:00:00Z',currency:'USD',results:[{productId:'synthetic-{7,8}/../pricing',scenario:'fixture',grossRevenueMinor:1234}]});
    const bytes=await workbook.xlsx.writeBuffer();
    const loaded=new ExcelJS.Workbook();await loaded.xlsx.load(bytes);
    assert.equal(loaded.getWorksheet('Plan Performance')!.getCell('A2').value,'synthetic-{7,8}/../pricing');
    assert.equal(loaded.getWorksheet('Plan Performance')!.getCell('E2').value,1234);
    assert.equal(loaded.worksheets.length,3);
  }finally{methods.forEach((name,i)=>{Core.prototype[name]=original[i];});}
});
