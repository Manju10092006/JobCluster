'use strict';
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes, randomInt } = require('node:crypto');
const Module = require('node:module');
const express = require('express');
const jwt = require('jsonwebtoken');

test('actual entrypoint serves originals only via authenticated download route', async () => {
    const secret = randomBytes(32).toString('hex');
    const previous = Object.fromEntries(['NODE_ENV','PORT','MONGODB_URI','JWT_SECRET','JOBCLUSTER_OPT_IN_RESUME_REVIEW'].map(k=>[k,process.env[k]]));
    Object.assign(process.env,{NODE_ENV:'test',PORT:'0',MONGODB_URI:'mongodb://127.0.0.1:1/fixture',JWT_SECRET:secret});
    delete process.env.JOBCLUSTER_OPT_IN_RESUME_REVIEW;
    const root = path.join(__dirname,'../uploads');
    const basename = 'resume-'+Date.now()+'-'+randomInt(1,1000000000)+'.txt';
    const fixture = path.join(root,basename);
    const content = 'Synthetic original file.';
    const entrypoint = path.resolve(__dirname,'../server.js');
    const modelPath = require.resolve('../models/ResumeHistory');
    const realLoad = Module._load, realListen = express.application.listen;
    const unrelated = new Set(['./routes/atsRoutes','./routes/saved_jobs','./routes/dashboardRoutes','./routes/profileRoutes','./routes/jobRoutes']);
    let server, ready,created=false;
    try {
        await fs.mkdir(root,{recursive:true});
        await fs.writeFile(fixture,content,{flag:'wx',mode:0o600});created=true;
        require.cache[modelPath] = {id:modelPath,filename:modelPath,loaded:true,exports:{
            findOne(query){return {async lean(){return query._id==='fixture-entry'&&query.userId==='fixture-owner'?{storedFilepath:basename}:null;}};}
        }};
        Module._load=function(request,parent,isMain){
            if(parent?.filename===entrypoint){
                if(request==='./utils/db')return async()=>{};
                if(request==='dotenv')return {config:()=>({parsed:{}})};
                if(unrelated.has(request))return express.Router();
            }
            return realLoad.apply(this,arguments);
        };
        express.application.listen=function(port,...args){
            assert.equal(String(port),'0');
            server=realListen.call(this,0,'127.0.0.1',...args.filter(x=>typeof x==='function'));
            ready=once(server,'listening');return server;
        };
        require(entrypoint);
        for(let i=0;i<100&&!ready;i++)await new Promise(r=>setTimeout(r,10));
        assert.ok(ready);await ready;
        const origin='http://127.0.0.1:'+server.address().port;
        const publicReply=await fetch(origin+'/uploads/'+basename);
        assert.equal(publicReply.status,404);assert.equal(publicReply.headers.get('cache-control'),'no-store');
        assert.equal((await publicReply.json()).success,false);
        const token=jwt.sign({id:'fixture-owner'},secret,{expiresIn:'2m'});
        const privateReply=await fetch(origin+'/api/resume/download/fixture-entry',{headers:{Authorization:'Bearer '+token}});
        assert.equal(privateReply.status,200);
        assert.equal(privateReply.headers.get('cache-control'),'no-store');
        assert.equal(await privateReply.text(),content);
    } finally {
        Module._load=realLoad;express.application.listen=realListen;
        if(server)await new Promise(resolve=>server.close(resolve));
        if(created)await fs.unlink(fixture);
        delete require.cache[modelPath];
        for(const [k,v] of Object.entries(previous)){if(v===undefined)delete process.env[k];else process.env[k]=v;}
    }
});
