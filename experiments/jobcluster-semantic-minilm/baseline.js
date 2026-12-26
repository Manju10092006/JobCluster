'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {rankJobSearch}=require('./rankJobSearch');
const fixture=JSON.parse(fs.readFileSync(path.join(__dirname,'fixture.json'),'utf8'));
process.stdout.write(JSON.stringify(Object.fromEntries(fixture.groups.map(g=>[g.id,rankJobSearch(g.query,g.jobs).map(j=>j.id)]))));