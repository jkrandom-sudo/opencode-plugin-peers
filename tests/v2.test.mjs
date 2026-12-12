import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin, { commandArguments, createPermissionHook, toV1Event, toV1Session } from "../dist/index.js"

function sessionInfo(id, over = {}) {
  return {
    id,
    projectID: "project-1",
    title: "work",
    time: { created: 100, updated: 200 },
    location: { directory: "/workspace/project" },
    ...over,
  }
}

/** A fake V2 plugin context with the domains the plugin uses. */
function fakeContext(options) {
  const tools = new Map()
  const commands = new Map()
  const hooks = {}
  const prompts = []
  const disposed = []
  let abortSignal
  const registration = (name) => ({ dispose: async () => { disposed.push(name) } })
  const ctx = {
    location: { directory: "/workspace/project", project: { id: "project-1" } },
    options,
    session: {
      list: async () => ({ data: [], cursor: {} }),
      get: async ({ sessionID }) => sessionInfo(sessionID),
      context: async () => [],
      prompt: async (input) => {
        prompts.push(input)
        return { id: input.id ?? `msg_${prompts.length}` }
      },
      hook: async (name, callback) => {
        hooks[`session.${name}`] = callback
        return registration(`session.${name}`)
      },
    },
    tool: {
      transform: async (callback) => {
        callback({ add: (definition) => tools.set(definition.name, definition) })
        return registration("tool")
      },
    },
    command: {
      transform: async (callback) => {
        callback({ add: (definition) => commands.set(definition.name, definition) })
        return registration("command")
      },
    },
    event: {
      subscribe: ({ signal } = {}) => {
        abortSignal = signal
        return {
          async *[Symbol.asyncIterator]() {
            await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }))
          },
        }
      },
    },
    permission: {
      hook: async (name, callback) => {
        hooks[`permission.${name}`] = callback
        return registration(`permission.${name}`)
      },
    },
  }
  return { ctx, tools, commands, hooks, prompts, disposed, signal: () => abortSignal }
}

test("default export has the V2 Plugin.define shape and keeps the V1 server entry", () => {
  assert.equal(plugin.id, "opencode-plugin-peers")
  assert.equal(typeof plugin.setup, "function")
  assert.equal(typeof plugin.server, "function")
})

test("setup does nothing in a context without server domains (for example the TUI)", async () => {
  assert.equal(await plugin.setup({ location: { directory: "/x" } }), undefined)
})

test("V2 setup registers tools, commands and hooks, and cleanup disposes them", async () => {
  const storageDir = await mkdtemp(join(tmpdir(), "peers-v2-setup-"))
  let cleanup
  try {
    const fake = fakeContext({ storageDir, name: "v2-peer", heartbeatMs: 60_000, sweepMs: 60_000 })
    cleanup = await plugin.setup(fake.ctx)
    assert.equal(typeof cleanup, "function")

    assert.deepEqual([...fake.tools.keys()].sort(), ["list_agents", "peer_message_status", "send_message"])
    const send = fake.tools.get("send_message")
    assert.equal(send.input.type, "object")
    assert.deepEqual(send.input.required.sort(), ["message", "to"])
    assert.deepEqual([...fake.commands.keys()].sort(), ["list-agents", "peers", "peers-inbox", "peers-name", "peers-outbox"])
    assert.equal(typeof fake.hooks["session.prompt"], "function")
    assert.equal(typeof fake.hooks["permission.evaluate"], "function")

    const listing = await fake.tools.get("list_agents").execute({}, { sessionID: "ses_v2" })
    assert.match(listing.content, /You are "v2-peer"/)

    await fake.commands.get("peers-name").execute({ sessionID: "ses_v2", prompt: { text: "/peers-name" }, delivery: "steer" })
    const shown = fake.prompts.at(-1)
    assert.equal(shown.sessionID, "ses_v2")
    assert.match(shown.text, /Current name: "v2-peer"/)

    await cleanup()
    cleanup = undefined
    assert.equal(fake.signal()?.aborted, true)
    assert.deepEqual(fake.disposed.sort(), ["command", "permission.evaluate", "session.prompt", "tool"])
  } finally {
    await cleanup?.()
    await rm(storageDir, { recursive: true, force: true })
  }
})

test("V2 events map onto the V1 shape the session runtime reads", () => {
  assert.deepEqual(toV1Event({ type: "session.status", data: { sessionID: "ses_1", status: { type: "busy" } } }), {
    type: "session.status",
    properties: { sessionID: "ses_1", status: { type: "busy" } },
  })
  const created = toV1Event({
    type: "session.created",
    created: 500,
    data: { sessionID: "ses_2", parentID: "ses_1", title: "child", location: { directory: "/w" } },
  })
  assert.deepEqual(created.properties.info, { id: "ses_2", directory: "/w", parentID: "ses_1", title: "child", time: { created: 500, updated: 500 } })
  assert.deepEqual(toV1Event({ type: "session.deleted", data: { sessionID: "ses_3" } }).properties.info, { id: "ses_3" })
  assert.equal(toV1Event({ type: "permission.asked", data: {} }), null)
})

test("V2 session info maps onto the V1 session shape", () => {
  assert.deepEqual(toV1Session(sessionInfo("ses_1", { parentID: "ses_0" }), "/fallback"), {
    id: "ses_1",
    directory: "/workspace/project",
    parentID: "ses_0",
    title: "work",
    time: { created: 100, updated: 200 },
  })
  assert.equal(toV1Session({ id: "ses_2", time: {} }, "/fallback").directory, "/fallback")
})

test("command arguments drop the leading command name", () => {
  assert.equal(commandArguments("peers-name", "/peers-name frontend"), "frontend")
  assert.equal(commandArguments("peers-name", "frontend"), "frontend")
  assert.equal(commandArguments("peers-inbox", "/peers-inbox"), "")
  assert.equal(commandArguments("peers", undefined), "")
})

const evaluation = (over = {}) => ({
  sessionID: "ses_1",
  action: "bash",
  resources: ["pwd"],
  source: { type: "tool", messageID: "msg_assistant" },
  effect: "ask",
  ...over,
})

test("permission hook: ask mode never changes a request", async () => {
  const hook = createPermissionHook("ask", async () => true)
  const event = evaluation()
  await hook(event)
  assert.equal(event.effect, "ask")
})

test("permission hook: allow mode approves peer turns only, and never protected requests", async () => {
  const peer = createPermissionHook("allow", async () => true)
  const local = createPermissionHook("allow", async () => false)
  const fromPeer = evaluation()
  await peer(fromPeer)
  assert.equal(fromPeer.effect, "allow")
  const fromUser = evaluation()
  await local(fromUser)
  assert.equal(fromUser.effect, "ask")
  const protectedRequest = evaluation({ action: "edit", resources: ["AGENTS.md"] })
  await peer(protectedRequest)
  assert.equal(protectedRequest.effect, "ask")
})

test("permission hook: OpenCode deny and allow rules always win", async () => {
  const hook = createPermissionHook("allow", async () => true)
  const denied = evaluation({ effect: "deny" })
  await hook(denied)
  assert.equal(denied.effect, "deny")
  const deny = createPermissionHook("deny", async () => true)
  const allowed = evaluation({ effect: "allow" })
  await deny(allowed)
  assert.equal(allowed.effect, "allow")
})

test("permission hook: deny mode rejects peer turns with a reason", async () => {
  const hook = createPermissionHook("deny", async () => true)
  const event = evaluation()
  await hook(event)
  assert.equal(event.effect, "deny")
  assert.match(event.message, /peerPermissions/)
})

test("permission hook: a failed provenance lookup leaves the request alone", async () => {
  const hook = createPermissionHook("allow", async () => { throw new Error("unreachable") })
  const event = evaluation()
  await hook(event)
  assert.equal(event.effect, "ask")
})

test("V2 end-to-end: send_message injects via ctx.session.prompt and provenance resolves through session.context", async () => {
  const storageDir = await mkdtemp(join(tmpdir(), "peers-v2-e2e-"))
  let cleanup
  try {
    const history = new Map()
    const fake = fakeContext({
      storageDir,
      name: "v2-e2e",
      peerPermissions: "allow",
      heartbeatMs: 60_000,
      sweepMs: 60_000,
    })
    fake.ctx.session.prompt = async (input) => {
      fake.prompts.push(input)
      const id = input.id ?? `msg_${fake.prompts.length}`
      const list = history.get(input.sessionID) ?? []
      list.push({ id, type: "user", text: input.text, metadata: input.metadata })
      history.set(input.sessionID, list)
      return { id }
    }
    fake.ctx.session.context = async ({ sessionID }) => history.get(sessionID) ?? []

    cleanup = await plugin.setup(fake.ctx)
    // Register two sessions in the same V2 host via list_agents / prompt hook.
    await fake.tools.get("list_agents").execute({}, { sessionID: "ses_alpha" })
    await fake.tools.get("list_agents").execute({}, { sessionID: "ses_beta" })

    const listing = await fake.tools.get("list_agents").execute({}, { sessionID: "ses_alpha" })
    const match = listing.content.match(/id (session-[A-Za-z0-9_-]+)/)
    assert.ok(match, `expected peer endpoint id in listing: ${listing.content}`)
    const betaEndpointId = match[1]

    const sent = await fake.tools.get("send_message").execute(
      { to: betaEndpointId, message: "ping from v2" },
      { sessionID: "ses_alpha" }
    )
    assert.match(sent.content, /delivered/)
    const injected = fake.prompts.find((p) => p.sessionID === "ses_beta")
    assert.ok(injected, "expected prompt injection into ses_beta")
    assert.equal(injected.delivery, "steer")
    assert.match(injected.text, /ping from v2/)
    assert.ok(injected.metadata?.peerMessage)

    // Simulate an assistant message after the injected peer prompt and a tool permission check.
    history.get("ses_beta").push({ id: "msg_asst_1", type: "assistant" })
    const peerPerm = evaluation({ sessionID: "ses_beta", source: { type: "tool", messageID: "msg_asst_1" } })
    await fake.hooks["permission.evaluate"](peerPerm)
    assert.equal(peerPerm.effect, "allow")

    // A later local user turn must not be auto-approved.
    history.get("ses_beta").push({ id: "msg_local_user", type: "user", text: "local" })
    history.get("ses_beta").push({ id: "msg_asst_2", type: "assistant" })
    const localPerm = evaluation({ sessionID: "ses_beta", source: { type: "tool", messageID: "msg_asst_2" } })
    await fake.hooks["permission.evaluate"](localPerm)
    assert.equal(localPerm.effect, "ask")
  } finally {
    await cleanup?.()
    await rm(storageDir, { recursive: true, force: true })
  }
})
