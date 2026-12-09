import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readdir, readFile, rm, stat, writeFile, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Registry, newInstanceId, pidAlive, uniqueName } from "../dist/registry.js"

const noopLogger = async () => {}

async function makeDir() {
  return mkdtemp(join(tmpdir(), "peers-registry-"))
}

function makeRegistry(peersDir, dynamic, over = {}) {
  return Registry({
    peersDir,
    instanceId: newInstanceId(),
    pid: process.pid,
    directory: "/tmp/proj",
    serverUrl: "http://127.0.0.1:4000",
    inboxUrl: "http://127.0.0.1:5000",
    inboxToken: "tok",
    pluginVersion: "0.1.0",
    heartbeatMs: 60_000,
    staleMs: 30_000,
    getDynamic: () => dynamic,
    logger: noopLogger,
    ...over,
  })
}

const dyn = { name: "alpha", inboundPolicy: "accept", activeSessionId: null, activeSessionTitle: null, busy: false, queuedCount: 0 }

test("start writes a 0600 entry file with expected fields", async () => {
  const dir = await makeDir()
  try {
    const reg = makeRegistry(dir, dyn)
    await reg.start()
    const files = await readdir(dir)
    assert.equal(files.length, 1)
    const entry = JSON.parse(await readFile(join(dir, files[0]), "utf8"))
    assert.equal(entry.name, "alpha")
    assert.equal(entry.inboundPolicy, "accept")
    assert.equal(entry.inboxUrl, "http://127.0.0.1:5000")
    assert.ok(entry.heartbeatAt > 0)
    const mode = (await stat(join(dir, files[0]))).mode & 0o777
    assert.equal(mode, 0o600)
    await reg.stop()
    assert.deepEqual(await readdir(dir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("heartbeat refreshes dynamic fields", async () => {
  const dir = await makeDir()
  try {
    const d = { ...dyn }
    const reg = makeRegistry(dir, d)
    await reg.start()
    d.activeSessionId = "ses_1"
    d.activeSessionTitle = "fix bug"
    d.busy = true
    d.queuedCount = 3
    await reg.heartbeat()
    const [file] = await readdir(dir)
    const entry = JSON.parse(await readFile(join(dir, file), "utf8"))
    assert.equal(entry.activeSessionId, "ses_1")
    assert.equal(entry.activeSessionTitle, "fix bug")
    assert.equal(entry.busy, true)
    assert.equal(entry.queuedCount, 3)
    await reg.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("list excludes self and flags stale entries", async () => {
  const dir = await makeDir()
  try {
    const reg = makeRegistry(dir, dyn)
    await reg.start()

    const staleFile = join(dir, "deadbeef.json")
    await writeFile(staleFile, JSON.stringify({
      version: 1, instanceId: "deadbeef", name: "ghost", pid: process.pid,
      hostname: "h", directory: "/x", serverUrl: "http://127.0.0.1:1",
      inboxUrl: "http://127.0.0.1:2", inboxToken: "t",
      activeSessionId: null, activeSessionTitle: null, inboundPolicy: "accept",
      startedAt: Date.now() - 120_000, heartbeatAt: Date.now() - 120_000,
      pluginVersion: "0.1.0",
    }))
    const peers = await reg.list()
    assert.equal(peers.length, 1)
    assert.equal(peers[0].alive, false)
    assert.match(peers[0].staleReason, /heartbeat/)
    await reg.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("pidAlive: own pid true, impossible pid false", () => {
  assert.equal(pidAlive(process.pid), true)
  assert.equal(pidAlive(2 ** 22 + 12345), false)
})

test("cleanupStale removes old dead-pid files only", async () => {
  const dir = await makeDir()
  try {
    const reg = makeRegistry(dir, dyn)
    await reg.start()
    const deadOld = join(dir, "deadold.json")
    await writeFile(deadOld, JSON.stringify({
      version: 1, instanceId: "deadold", name: "x", pid: 2 ** 22 + 999,
      hostname: "h", directory: "/x", serverUrl: "http://127.0.0.1:1",
      inboxUrl: "http://127.0.0.1:2", inboxToken: "t",
      activeSessionId: null, activeSessionTitle: null, inboundPolicy: "accept",
      startedAt: 0, heartbeatAt: 0, pluginVersion: "0.1.0",
    }))
    const past = new Date(Date.now() - 10 * 60_000)
    await utimes(deadOld, past, past)

    const freshDead = join(dir, "freshdead.json")
    await writeFile(freshDead, JSON.stringify({
      version: 1, instanceId: "freshdead", name: "y", pid: 2 ** 22 + 999,
      hostname: "h", directory: "/x", serverUrl: "http://127.0.0.1:1",
      inboxUrl: "http://127.0.0.1:2", inboxToken: "t",
      activeSessionId: null, activeSessionTitle: null, inboundPolicy: "accept",
      startedAt: Date.now(), heartbeatAt: Date.now(), pluginVersion: "0.1.0",
    }))

    const removed = await reg.cleanupStale()
    assert.equal(removed, 1)
    const files = (await readdir(dir)).sort()
    assert.ok(files.includes("freshdead.json"))
    assert.ok(!files.includes("deadold.json"))
    await reg.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("uniqueName appends suffix on conflict with alive peer", () => {
  const alive = { entry: { name: "beta" }, alive: true, staleReason: null }
  const dead = { entry: { name: "gamma" }, alive: false, staleReason: "x" }
  assert.deepEqual(uniqueName("alpha", [alive]), { name: "alpha", changed: false })
  assert.deepEqual(uniqueName("beta", [alive]), { name: "beta-2", changed: true })
  assert.deepEqual(uniqueName("gamma", [dead]), { name: "gamma", changed: false })
})

test("v2 registry publishes one endpoint per session plus the most-recent v1 compatibility entry", async () => {
  const dir = await makeDir()
  try {
    const endpoints = [
      {
        endpointId: "session-alpha",
        sessionId: "ses_alpha",
        title: "same title",
        name: "project",
        directory: "/tmp/proj",
        status: "busy",
        startedAt: 100,
        updatedAt: 300,
        queuedCount: 1,
      },
      {
        endpointId: "session-beta",
        sessionId: "ses_beta",
        parentSessionId: "ses_alpha",
        title: "same title",
        name: "project",
        directory: "/tmp/proj",
        status: "idle",
        startedAt: 200,
        updatedAt: 400,
        queuedCount: 0,
      },
    ]
    const reg = makeRegistry(dir, dyn, {
      instanceId: "process-a",
      getEndpoints: () => endpoints,
      transport: { type: "unix", path: "/tmp/ocp-501/process-a.sock" },
      peerPermissions: "allow",
    })
    await reg.start()

    const files = (await readdir(dir)).sort()
    assert.equal(files.length, 3)
    const entries = await Promise.all(files.map(async (file) => ({
      file,
      entry: JSON.parse(await readFile(join(dir, file), "utf8")),
      mode: (await stat(join(dir, file))).mode & 0o777,
    })))
    assert.ok(entries.every(({ mode }) => mode === 0o600))

    const v2 = entries.filter(({ entry }) => entry.version === 2).map(({ entry }) => entry)
    assert.deepEqual(v2.map((entry) => entry.endpointId).sort(), ["session-alpha", "session-beta"])
    assert.deepEqual(v2[0].capabilities, ["local", "protocol-v2", "prompt-async", "ack"])
    assert.deepEqual(v2[0].policy, { inboundPolicy: "accept", peerPermissions: "allow" })
    assert.equal(v2[0].processId, "process-a")
    assert.equal(v2[0].transport.type, "unix")

    const compatibility = entries.find(({ entry }) => entry.version === 1).entry
    assert.equal(compatibility.activeSessionId, "ses_beta")
    assert.equal(compatibility.instanceId, "process-a")

    const listed = await reg.list()
    assert.deepEqual(listed.map(({ entry }) => entry.endpointId).sort(), ["session-alpha", "session-beta"])
    await reg.stop()
    assert.deepEqual(await readdir(dir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("registry dual-reads a legacy v1 process beside v2 session endpoints", async () => {
  const dir = await makeDir()
  try {
    const reg = makeRegistry(dir, dyn, {
      instanceId: "self-process",
      getEndpoints: () => [],
      transport: { type: "tcp", host: "127.0.0.1", port: 5010 },
      peerPermissions: "allow",
    })
    await reg.start()
    const now = Date.now()
    await writeFile(join(dir, "legacy.json"), JSON.stringify({
      version: 1, instanceId: "legacy-process", name: "legacy", pid: process.pid,
      hostname: "h", directory: "/legacy", serverUrl: "http://127.0.0.1:1",
      inboxUrl: "http://127.0.0.1:2", inboxToken: "example-legacy-token",
      activeSessionId: "ses_legacy", activeSessionTitle: "old", inboundPolicy: "accept",
      startedAt: now, heartbeatAt: now, pluginVersion: "0.1.7",
    }))
    await writeFile(join(dir, "remote-compat.json"), JSON.stringify({
      version: 1, instanceId: "remote-process", name: "remote", pid: process.pid,
      hostname: "h", directory: "/remote", serverUrl: "", inboxUrl: "http+unix://x",
      inboxToken: "example-remote-token", activeSessionId: "ses_remote", activeSessionTitle: "new",
      inboundPolicy: "accept", startedAt: now, heartbeatAt: now, pluginVersion: "0.1.7",
    }))
    await writeFile(join(dir, "remote-v2.json"), JSON.stringify({
      version: 2, endpointId: "session-remote", processId: "remote-process", pid: process.pid,
      sessionId: "ses_remote", title: "new", name: "remote", hostname: "h", directory: "/remote",
      status: "idle", transport: { type: "unix", path: "/tmp/remote.sock" }, inboxToken: "example-remote-token",
      capabilities: ["local", "protocol-v2", "prompt-async", "ack"],
      timestamps: { startedAt: now, updatedAt: now, heartbeatAt: now },
      policy: { inboundPolicy: "accept", peerPermissions: "allow" }, pluginVersion: "0.1.7",
      activeSessionId: "ses_remote", activeSessionTitle: "new", busy: false, queuedCount: 0,
      inboundPolicy: "accept", startedAt: now, heartbeatAt: now,
    }))

    const listed = await reg.list()
    assert.deepEqual(listed.map(({ entry }) => entry.version).sort(), [1, 2])
    assert.deepEqual(listed.map(({ entry }) => entry.version === 2 ? entry.endpointId : entry.instanceId).sort(), ["legacy-process", "session-remote"])
    await reg.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("registry deduplicates a restarted v2 endpoint in favor of the live newest process", async () => {
  const dir = await makeDir()
  try {
    const reg = makeRegistry(dir, dyn)
    await reg.start()
    const now = Date.now()
    const base = {
      version: 2, endpointId: "session-restarted", sessionId: "ses_same", title: "same", name: "project",
      hostname: "localhost", directory: "/tmp/proj", status: "idle", transport: { type: "tcp", host: "127.0.0.1", port: 1 },
      serverUrl: "", inboxUrl: "http://127.0.0.1:1", inboxToken: "token", capabilities: ["ack"],
      timestamps: { startedAt: now - 1000, updatedAt: now, heartbeatAt: now },
      policy: { inboundPolicy: "accept", peerPermissions: "allow" }, pluginVersion: "0.2.0",
      activeSessionId: "ses_same", activeSessionTitle: "same", busy: false, queuedCount: 0,
      inboundPolicy: "accept", startedAt: now - 1000, heartbeatAt: now,
    }
    await writeFile(join(dir, "old.v2.json"), JSON.stringify({ ...base, processId: "old", pid: 2 ** 22 + 123 }))
    await writeFile(join(dir, "new.v2.json"), JSON.stringify({ ...base, processId: "new", pid: process.pid, heartbeatAt: now + 1, timestamps: { ...base.timestamps, heartbeatAt: now + 1 } }))
    const peers = (await reg.list()).filter((peer) => peer.entry.version === 2 && peer.entry.endpointId === "session-restarted")
    assert.equal(peers.length, 1)
    assert.equal(peers[0].alive, true)
    assert.equal(peers[0].entry.processId, "new")
    await reg.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("concurrent v2 heartbeats publish complete registry files", async () => {
  const dir = await makeDir()
  try {
    let updatedAt = 1
    const reg = makeRegistry(dir, dyn, {
      instanceId: "concurrent-process",
      getEndpoints: () => [{
        endpointId: "session-concurrent",
        sessionId: "ses_concurrent",
        title: "concurrent",
        name: "project",
        directory: "/tmp/proj",
        status: "busy",
        startedAt: 1,
        updatedAt: updatedAt++,
        queuedCount: 0,
      }],
      transport: { type: "unix", path: "/tmp/concurrent.sock" },
      peerPermissions: "allow",
    })
    await reg.start()

    await Promise.all(Array.from({ length: 20 }, () => reg.heartbeat()))
    const files = await readdir(dir)
    assert.equal(files.length, 2)
    for (const file of files) {
      const entry = JSON.parse(await readFile(join(dir, file), "utf8"))
      assert.ok(entry.version === 1 || entry.version === 2)
    }
    await reg.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("registry stop rejects late heartbeats and leaves no republished files", async () => {
  const dir = await makeDir()
  try {
    let dynamicReads = 0
    const reg = makeRegistry(dir, dyn, {
      instanceId: "stopping-process",
      getDynamic: () => { dynamicReads++; return dyn },
      getEndpoints: () => [{
        endpointId: "session-stopping",
        sessionId: "ses_stopping",
        title: "stopping",
        name: "project",
        directory: "/tmp/proj",
        status: "idle",
        startedAt: 1,
        updatedAt: 1,
        queuedCount: 0,
      }],
      transport: { type: "unix", path: "/tmp/stopping.sock" },
    })
    await reg.start()
    const readsBeforeStop = dynamicReads

    const stopping = reg.stop()
    const lateHeartbeat = reg.heartbeat()
    await Promise.all([stopping, lateHeartbeat])
    assert.equal(dynamicReads, readsBeforeStop)
    assert.deepEqual(await readdir(dir), [])

    await reg.heartbeat()
    assert.equal(dynamicReads, readsBeforeStop)
    assert.deepEqual(await readdir(dir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("heartbeat prunes v2 files for endpoints no longer published", async () => {
  const dir = await makeDir()
  try {
    const endpoint = (id) => ({
      endpointId: `session-${id}`,
      sessionId: `ses_${id}`,
      title: id,
      name: "project",
      directory: "/tmp/proj",
      status: "idle",
      startedAt: 100,
      updatedAt: 200,
      queuedCount: 0,
    })
    let published = [endpoint("alpha"), endpoint("beta")]
    const reg = makeRegistry(dir, dyn, {
      instanceId: "process-prune",
      getEndpoints: () => published,
      getCompatibilityEndpointId: () => "session-alpha",
      transport: { type: "unix", path: "/tmp/ocp-501/process-prune.sock" },
      peerPermissions: "allow",
    })
    await reg.start()
    assert.equal((await readdir(dir)).filter((f) => f.endsWith(".v2.json")).length, 2)

    // beta stops being published (session deleted / no longer active)
    published = [endpoint("alpha")]
    await reg.heartbeat()
    const files = await readdir(dir)
    assert.deepEqual(files.filter((f) => f.endsWith(".v2.json")), ["process-prune.session-alpha.v2.json"])
    await reg.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("concurrent registries writing the same endpoint files never collide on a temp file", async () => {
  const dir = await makeDir()
  try {
    const endpoints = Array.from({ length: 4 }, (_, i) => ({
      endpointId: `session-${i}`, sessionId: `ses_${i}`, title: `t${i}`, name: `n${i}`,
      status: "idle", queuedCount: 0, startedAt: Date.now(), updatedAt: Date.now(),
    }))
    const make = () => makeRegistry(dir, dyn, {
      instanceId: "shared-process",
      getEndpoints: () => endpoints,
      transport: { type: "tcp", host: "127.0.0.1", port: 5010 },
      peerPermissions: "allow",
    })
    const first = make()
    const second = make()
    await first.start()
    await second.start()
    const results = await Promise.allSettled(Array.from({ length: 100 }, (_, i) => (i % 2 ? first : second).heartbeat()))
    assert.deepEqual(results.filter((result) => result.status === "rejected").map((result) => String(result.reason)), [])
    assert.deepEqual((await readdir(dir)).filter((file) => file.endsWith(".tmp")), [])
    await first.stop()
    await second.stop()
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})
