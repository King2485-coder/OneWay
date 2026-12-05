// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {unzipSync,strFromU8} from 'fflate';
import {XMLParser} from 'fast-xml-parser';
import {resultsWorkbook} from '../src/routes/adminPricing';
test('pricing XLSX preserves sheets, numbers, inert user text, frozen headers and filters',async()=>{
  const bytes=await resultsWorkbook({completedAt:'2026-12-05T00:00:00Z',currency:'USD',results:[{productId:'=HYPERLINK("https://invalid/") <&> {7,8}/../✓',scenario:'fixture',grossRevenueMinor:1234}]});
  const zip=unzipSync(bytes),parser=new XMLParser({ignoreAttributes:false});
  const xml=(path:string)=>strFromU8(zip[path]);
  const workbook=parser.parse(xml('xl/workbook.xml'));
  assert.deepEqual(workbook.workbook.sheets.sheet.map((s:any)=>s['@_name']),['Executive Summary','Plan Performance','Recommendations']);
  const sheet=parser.parse(xml('xl/worksheets/sheet2.xml')).worksheet;
  assert.equal(sheet.sheetViews.sheetView.pane['@_ySplit'],'1');
  assert.equal(sheet.autoFilter['@_ref'],'A1:O1');
  const cells=sheet.sheetData.row[1].c;
  const product=cells.find((c:any)=>c['@_r']==='A2');assert.equal(product['@_t'],'s');
  const shared=parser.parse(xml('xl/sharedStrings.xml')).sst.si;
  assert.equal(shared[Number(product.v)].t,'=HYPERLINK("https://invalid/") <&> {7,8}/../✓');
  assert.equal(cells.find((c:any)=>c['@_r']==='E2').v,1234);
  assert.equal(xml('xl/worksheets/sheet2.xml').includes('<f>'),false);
});
