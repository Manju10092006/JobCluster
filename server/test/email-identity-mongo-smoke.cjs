'use strict';
// Optional actual Mongo replica-set smoke. No production URI, credentials or DB.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomBytes, randomUUID } = require('node:crypto');
const { mongo: { MongoClient } } = require('mongoose');
const { EmailIdentityStore, NAMES, LEASE_MS } = require('../services/emailIdentityStore');

const uri = process.env.JOBCLUSTER_EMAIL_MONGO_SMOKE_URI;
test('disposable loopback Mongo replica set: atomic identity, encrypted outbox and lease fencing',
  { skip: !uri && 'set JOBCLUSTER_EMAIL_MONGO_SMOKE_URI to a disposable loopback replica set' }, async () => {
    // Explicit directConnection prevents discovery of another host. Do not
    // allow credentials, database name, TLS/proxy overrides or remote URI.
    const match = /^mongodb:\/\/127\.0\.0\.1:([0-9]{1,5})\/\?replicaSet=([A-Za-z0-9_-]{1,64})&directConnection=true$/.exec(uri);
    assert.ok(match && Number(match[1]) > 0 && Number(match[1]) <= 65535,
      'test URI must be exact credential-free loopback replica-set direct connection');
    const databaseName = 'jc_email_smoke_' + randomUUID().replaceAll('-', '');
    const client = new MongoClient(uri, {
      serverSelectionTimeoutMS: 4000, connectTimeoutMS: 4000, socketTimeoutMS: 8000,
      maxPoolSize: 4,
    });
    let connected = false;
    try {
      await client.connect();
      connected = true;
      let now = Date.now();
      const options = { client, databaseName, enabled: true, clock: () => now,
        lookupKey: randomBytes(32).toString('hex'), outboxKey: randomBytes(32).toString('hex') };
      const store = new EmailIdentityStore(options);
      await store.initialize();
      const signup = { email: 'synthetic-mongo@example.test', mode: 'signup', source: 'synthetic-local' };
      assert.deepEqual(await store.begin(signup), { accepted: true });
      const first = await store.claimDelivery({ enabled: true });
      assert.ok(first);
      const db = client.db(databaseName);
      const all = await Promise.all(Object.values(NAMES).map(name => db.collection(name).find({}).toArray()));
      const storage = JSON.stringify(all);
      assert.ok(!storage.includes(first.email) && !storage.includes(first.code));
      now += LEASE_MS + 1;
      assert.equal(await store.acknowledgeDelivery(first), false);
      const reclaimed = await store.claimDelivery({ enabled: true });
      assert.equal(reclaimed.deliveryId, first.deliveryId);
      assert.notEqual(reclaimed.leaseId, first.leaseId);
      assert.equal(await store.failDelivery(first), false);
      assert.equal(await store.acknowledgeDelivery(reclaimed), true);
      const results = await Promise.all([store.finish({ ...signup, code: reclaimed.code }),
        store.finish({ ...signup, code: reclaimed.code })]);
      const verified = results.filter(x => x.verified);
      assert.equal(verified.length, 1);
      assert.equal(await db.collection(NAMES.identities).countDocuments(), 1);
      assert.equal(await db.collection(NAMES.challenges).countDocuments(), 0);
      const restarted = new EmailIdentityStore(options);
      await restarted.initialize();
      const signin = { ...signup, mode: 'signin' };
      await restarted.begin(signin);
      const code = await restarted.claimDelivery({ enabled: true });
      const recovered = await restarted.finish({ ...signin, code: code.code });
      assert.equal(recovered.accountId, verified[0].accountId);
      assert.equal(await db.collection(NAMES.outbox).countDocuments(), 0);
      for (const name of [NAMES.challenges, NAMES.quotas, NAMES.outbox]) {
        const index = (await db.collection(name).indexes()).find(x => x.name === 'expiry_ttl');
        assert.equal(index.expireAfterSeconds, 0);
      }
    } finally {
      // The random database was created solely by this fixture. Do not
      // drop any supplied database or reuse a user database name.
      if (connected) {
        try { await client.db(databaseName).dropDatabase(); }
        finally { await client.close(); }
      } else await client.close();
    }
});
