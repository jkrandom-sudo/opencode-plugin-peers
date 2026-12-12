/**
 * OpenCode V2 plugin entry (`Plugin.define({ id, setup })`).
 *
 * V2 replaced the V1 hooks object with a plugin context: tools, commands,
 * hooks and the event stream are registered on their own domain, and the
 * context itself is the server client. The messaging machinery (registry,
 * listener, spool, delivery, outbox, sender, gating, commands) is unchanged:
 * this module gives it a V1-shaped client backed by the V2 context, then
 * registers the V1 tools and commands through the V2 domains.
 *
 * Mapping (see opencode.ai/docs/build/plugins/migrate-v1):
 *   - `tool` map              -> ctx.tool.transform(editor.add)
 *   - `config` + `command.execute.before` -> ctx.command.transform
 *   - `event`                 -> ctx.event.subscribe
 *   - `chat.message`          -> ctx.session.hook("prompt")
 *   - permission auto-reply   -> ctx.permission.hook("evaluate")
 *   - `dispose`               -> the cleanup function returned by setup
 */

import { z } from "zod"
import { INJECTED_COMMANDS, PeersPlugin } from "./index.js"
import { resolveConfig } from "./config.js"
import { isProtectedPermission } from "./permissions.js"
import type { PeerPermissionMode, PluginConfig } from "./types.js"

type Json = Record<string, unknown>
type Registration = { readonly dispose?: () => Promise<void> }

/** The part of the V2 plugin context this plugin uses (structural, so no runtime dependency on @opencode/plugin). */
export interface V2Context {
  readonly location?: { readonly directory?: string; readonly project?: unknown }
  readonly options?: Json
  readonly session: {
    readonly list: (input: Json) => Promise<unknown>
    readonly get: (input: { sessionID: string }) => Promise<unknown>
    readonly context: (input: { sessionID: string }) => Promise<unknown>
    readonly prompt: (input: Json) => Promise<unknown>
    readonly hook: (name: "prompt", callback: (event: Json) => Promise<void> | void) => Promise<Registration>
  }
  readonly tool: { readonly transform: (callback: (editor: ToolEditor) => void) => Promise<Registration> }
  readonly command: { readonly transform: (callback: (editor: CommandEditor) => void) => Promise<Registration> }
  readonly event: { readonly subscribe: (options?: { types?: readonly string[]; signal?: AbortSignal }) => AsyncIterable<Json> }
  readonly permission?: {
    readonly hook: (name: "evaluate", callback: (event: PermissionEvaluation) => Promise<void> | void) => Promise<Registration>
  }
}

interface ToolEditor {
  add(tool: {
    name: string
    description: string
    input: Json
    execute: (input: Json, context: { sessionID?: string; messageID?: string; agent?: string }) => Promise<{ content: string }>
  }): void
}

interface CommandEditor {
  add(command: {
    name: string
    description?: string
    execute: (input: { sessionID: string; prompt?: { text?: string }; delivery?: "steer" | "queue" }) => Promise<void>
  }): void
}

export interface PermissionEvaluation {
  readonly sessionID: string
  readonly action: string
  readonly resources: ReadonlyArray<string>
  readonly metadata?: Json
  readonly source?: { readonly type?: string; readonly messageID?: string }
  effect: "allow" | "deny" | "ask"
  message?: string
}

/** Server events the session runtime reads. */
const EVENT_TYPES = ["session.created", "session.deleted", "session.renamed", "session.status", "session.idle"] as const

const CACHE_CAP = 500

function warn(message: string, extra?: unknown): void {
  console.warn(`[opencode-plugin-peers] ${message}`, extra ?? "")
}

/** Insertion-ordered set that forgets its oldest entries past a cap. */
class BoundedSet {
  private readonly items = new Set<string>()
  constructor(private readonly cap: number) {}
  add(value: string): void {
    this.items.delete(value)
    this.items.add(value)
    if (this.items.size > this.cap) {
      const oldest = this.items.values().next().value
      if (oldest !== undefined) this.items.delete(oldest)
    }
  }
  has(value: string): boolean {
    return this.items.has(value)
  }
}

/** Map a V2 SessionInfo onto the V1 session shape the runtime reads. */
export function toV1Session(info: Json, fallbackDirectory: string): Json {
  const time = (info.time ?? {}) as Json
  const location = info.location as Json | undefined
  const created = Number(time.created ?? 0)
  return {
    id: String(info.id),
    directory: typeof location?.directory === "string" ? location.directory : fallbackDirectory,
    ...(typeof info.parentID === "string" ? { parentID: info.parentID } : {}),
    title: typeof info.title === "string" ? info.title : "",
    time: { created, updated: Number(time.updated ?? created) },
  }
}

/** Map a V2 server event (`{ type, data }`) onto the V1 `{ type, properties }` shape. */
export function toV1Event(event: Json): { type: string; properties: Json } | null {
  const type = typeof event.type === "string" ? event.type : ""
  const data = (event.data ?? {}) as Json
  if (!type || type.startsWith("permission.")) return null
  if (type === "session.created") {
    const location = data.location as Json | undefined
    const created = Number(event.created ?? Date.now())
    return {
      type,
      properties: {
        ...data,
        info: {
          id: data.sessionID,
          directory: typeof location?.directory === "string" ? location.directory : "",
          ...(typeof data.parentID === "string" ? { parentID: data.parentID } : {}),
          title: typeof data.title === "string" ? data.title : "",
          time: { created, updated: created },
        },
      },
    }
  }
  if (type === "session.deleted") return { type, properties: { ...data, info: { id: data.sessionID } } }
  return { type, properties: data }
}

async function listSessions(ctx: V2Context, filter: Json): Promise<Json[]> {
  const sessions: Json[] = []
  let cursor: string | undefined
  for (let page = 0; page < 20; page++) {
    const response = (await ctx.session.list(cursor ? { cursor, limit: 100 } : { ...filter, limit: 100 })) as {
      data?: Json[]
      cursor?: { next?: string | null }
    }
    sessions.push(...(response?.data ?? []))
    cursor = response?.cursor?.next ?? undefined
    if (!cursor) break
  }
  return sessions
}

/** The V1-shaped client the machinery already calls, backed by the V2 context. */
function createV1Client(ctx: V2Context, directory: string, injected: BoundedSet) {
  return {
    app: {
      async log(args: { body: { level: string; message: string; extra?: unknown } }) {
        if (args.body.level === "warn" || args.body.level === "error") warn(args.body.message, args.body.extra)
      },
    },
    session: {
      async list(args?: { query?: { directory?: string } }) {
        const sessions = await listSessions(ctx, { directory: args?.query?.directory ?? directory })
        return { data: sessions.map((session) => toV1Session(session, directory)) }
      },
      /** V2 has no status snapshot for plugins; busy state arrives through session.status events. */
      async status() {
        return { data: {} }
      },
      async get(args: { path: { id: string } }) {
        const info = (await ctx.session.get({ sessionID: args.path.id })) as Json | undefined
        return { data: info ? toV1Session(info, directory) : undefined }
      },
      async children(args: { path: { id: string } }) {
        const sessions = await listSessions(ctx, { parentID: args.path.id })
        return { data: sessions.map((session) => toV1Session(session, directory)) }
      },
      /**
       * Peer-message injection. V2 prompts carry the deterministic message ID
       * and the peerMessage metadata; "steer" delivers into a busy session at
       * its next step, like V1 promptAsync did.
       */
      async promptAsync(args: {
        path: { id: string }
        body: { messageID?: string; parts: Array<{ text?: string; metadata?: Json }> }
      }) {
        const text = args.body.parts.map((part) => part.text ?? "").join("\n")
        const metadata = args.body.parts.find((part) => part.metadata)?.metadata
        const id = args.body.messageID
        if (id) injected.add(id)
        const admitted = (await ctx.session.prompt({
          sessionID: args.path.id,
          ...(id ? { id } : {}),
          text,
          ...(metadata ? { metadata } : {}),
          delivery: "steer",
        })) as { id?: unknown } | undefined
        if (typeof admitted?.id === "string") injected.add(admitted.id)
        return { data: admitted }
      },
    },
  }
}

/**
 * Peer-turn provenance for V2: find the tool call's assistant message in the
 * session context, walk back to the user message that started the turn, and
 * check whether this plugin injected it (known ID or peerMessage metadata).
 */
function createPeerTurnCheck(ctx: V2Context, injected: BoundedSet) {
  const verdicts = new Map<string, boolean>()
  return async (sessionID: string, messageID: string): Promise<boolean> => {
    const key = `${sessionID}:${messageID}`
    const cached = verdicts.get(key)
    if (cached !== undefined) return cached
    const messages = (await ctx.session.context({ sessionID })) as Json[] | undefined
    const list = Array.isArray(messages) ? messages : []
    const index = list.findIndex((message) => message.id === messageID)
    if (index < 0) return false // not visible yet: do not cache
    let verdict = false
    for (let i = index; i >= 0; i--) {
      if (list[i].type !== "user") continue
      const metadata = list[i].metadata as Json | undefined
      verdict = injected.has(String(list[i].id)) || Boolean(metadata?.peerMessage)
      break
    }
    if (verdicts.size >= CACHE_CAP) {
      const oldest = verdicts.keys().next().value
      if (oldest !== undefined) verdicts.delete(oldest)
    }
    verdicts.set(key, verdict)
    return verdict
  }
}

/**
 * The V2 replacement for the V1 event-based permission auto-reply. It only
 * changes requests that would prompt ("ask"), so OpenCode deny and allow
 * rules always win, and only in turns started by a peer message.
 */
export function createPermissionHook(
  mode: PeerPermissionMode,
  isPeerTurn: (sessionID: string, messageID: string) => Promise<boolean>
): (event: PermissionEvaluation) => Promise<void> {
  return async (event) => {
    if (mode === "ask" || event.effect !== "ask") return
    const messageID = event.source?.messageID
    if (typeof messageID !== "string" || !event.sessionID) return
    let peer = false
    try {
      peer = await isPeerTurn(event.sessionID, messageID)
    } catch (err) {
      warn("peer-turn lookup failed; leaving permission to OpenCode", String(err))
      return
    }
    if (!peer) return
    if (mode === "allow") {
      const props = { permission: event.action, action: event.action, resources: event.resources, metadata: event.metadata }
      if (isProtectedPermission(props)) {
        warn("protected peer permission left to OpenCode policy", { action: event.action })
        return
      }
      event.effect = "allow"
      return
    }
    event.effect = "deny"
    event.message = 'Denied by opencode-plugin-peers: peerPermissions is "deny" for turns started by a peer message.'
  }
}

function inputSchema(args: z.ZodRawShape): Json {
  const schema = z.toJSONSchema(z.object(args)) as Json
  delete schema.$schema
  return schema
}

/** Command arguments: the prompt text without a leading `/name` token. */
export function commandArguments(name: string, text: string | undefined): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return (text ?? "").trim().replace(new RegExp(`^/${escaped}(?:\\s+|$)`), "")
}

type V1Tool = {
  description: string
  args: z.ZodRawShape
  execute: (args: Json, context: Json) => Promise<string | { output: string }>
}

type V1Hooks = {
  tool?: Record<string, V1Tool>
  event?: (input: { event: { type?: string; properties?: Json } }) => Promise<void>
  "chat.message"?: (input: { sessionID: string }, output: unknown) => Promise<void>
  "command.execute.before"?: (
    input: { command: string; sessionID: string; arguments: string },
    output: { parts: Array<{ type: string; text: string }> }
  ) => Promise<void>
  dispose?: () => Promise<void> | void
}

export async function setup(ctx: V2Context): Promise<(() => Promise<void>) | void> {
  // OpenCode can call setup in contexts without the server domains (for
  // example the TUI). The messaging machinery belongs to the server only.
  if (
    typeof ctx?.tool?.transform !== "function" ||
    typeof ctx?.command?.transform !== "function" ||
    typeof ctx?.event?.subscribe !== "function" ||
    typeof ctx?.session?.prompt !== "function"
  ) {
    return
  }

  const directory = ctx.location?.directory ?? process.cwd()
  const options = (ctx.options ?? {}) as Partial<PluginConfig>
  const mode = resolveConfig(options).peerPermissions
  const injected = new BoundedSet(CACHE_CAP)
  const client = createV1Client(ctx, directory, injected)

  const hooks = (await PeersPlugin(
    { client, directory, worktree: directory, project: ctx.location?.project, serverUrl: undefined } as never,
    options
  )) as unknown as V1Hooks
  const registrations: Registration[] = []
  const noteActivity = (sessionID: string) => hooks["chat.message"]?.({ sessionID }, {}) ?? Promise.resolve()

  try {
    registrations.push(
      await ctx.tool.transform((editor) => {
        for (const [name, definition] of Object.entries(hooks.tool ?? {})) {
          editor.add({
            name,
            description: definition.description,
            input: inputSchema(definition.args),
            async execute(input, context) {
              // The calling session must be a registered endpoint (send_message checks it).
              if (context?.sessionID) await noteActivity(context.sessionID)
              const result = await definition.execute(input, {
                sessionID: context?.sessionID,
                messageID: context?.messageID,
                agent: context?.agent,
                directory,
                worktree: directory,
                abort: new AbortController().signal,
                metadata: () => {},
                ask: async () => {},
              })
              return { content: typeof result === "string" ? result : result.output }
            },
          })
        }
      })
    )

    registrations.push(
      await ctx.command.transform((editor) => {
        for (const [name, definition] of Object.entries(INJECTED_COMMANDS)) {
          editor.add({
            name,
            description: definition.description,
            async execute({ sessionID, prompt, delivery }) {
              await noteActivity(sessionID)
              const output = { parts: [{ type: "text", text: "" }] }
              await hooks["command.execute.before"]?.(
                { command: name, sessionID, arguments: commandArguments(name, prompt?.text) },
                output
              )
              const text = output.parts[0]?.text
              if (!text) throw new Error(`/${name}: this session is not registered with opencode-plugin-peers yet`)
              await ctx.session.prompt({ sessionID, text, delivery: delivery ?? "steer" })
            },
          })
        }
      })
    )

    registrations.push(
      await ctx.session.hook("prompt", (event) => {
        const sessionID = event?.sessionID
        if (typeof sessionID === "string") void noteActivity(sessionID).catch((err) => warn("activity update failed", String(err)))
      })
    )

    if (typeof ctx.permission?.hook === "function") {
      registrations.push(await ctx.permission.hook("evaluate", createPermissionHook(mode, createPeerTurnCheck(ctx, injected))))
    } else if (mode !== "ask") {
      warn(`peerPermissions "${mode}" needs ctx.permission.hook, which this OpenCode build lacks; using OpenCode's own rules`)
    }
  } catch (err) {
    await hooks.dispose?.()
    throw err
  }

  const controller = new AbortController()
  void (async () => {
    try {
      for await (const raw of ctx.event.subscribe({ types: EVENT_TYPES, signal: controller.signal })) {
        if (controller.signal.aborted) break
        try {
          let event = toV1Event(raw)
          if (event?.type === "session.renamed") {
            const sessionID = event.properties.sessionID
            const info = typeof sessionID === "string" ? ((await ctx.session.get({ sessionID })) as Json | undefined) : undefined
            event = info ? { type: "session.updated", properties: { info: toV1Session(info, directory) } } : null
          }
          if (event) await hooks.event?.({ event })
        } catch (err) {
          warn("failed to handle server event", String(err))
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) warn("server event subscription ended", String(err))
    }
  })()

  return async () => {
    controller.abort()
    for (const registration of registrations) await registration.dispose?.().catch(() => {})
    await hooks.dispose?.()
  }
}
