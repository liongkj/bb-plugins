import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type Database from "better-sqlite3";
import { z } from "zod";
import { apiKeyMessage } from "./api-key-errors.js";
import type { PoolKvStorage } from "./core-storage.js";
import {
  accountSchema,
  accountSecretSchema,
  EMPTY_FAMILY_WEEKLY,
  hubTokenSummarySchema,
  providerSchema,
  quotaSchema,
  resetCreditsSchema,
  type Account,
  type AccountQuota,
  type AccountSecret,
  type HubTokenSummary,
  type PoolProvider,
  type ResetCredits,
} from "./contracts.js";

const ACCOUNTS_KEY = "accounts:v1";
const ACCOUNT_LAST_USED_PERSIST_MS = 60 * 1_000;
const accountsSchema = z.array(accountSchema);
const HUB_TOKEN_PREFIX = "hub-token-";
const THREAD_TOKEN_PREFIX = "hub-thread-token-";
const HUB_TOKEN_GRACE_MS = 10 * 60 * 1_000;
const HUB_TOKEN_LAST_USED_PERSIST_MS = 60 * 1_000;

const tokenValueSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const priorHubTokenSchema = z
  .object({
    value: tokenValueSchema,
    expiresAt: z.number().int().nonnegative(),
  })
  .strict();
const storedHubTokenSchema = z
  .object({
    hostId: z.string().min(1),
    value: tokenValueSchema,
    machineHostId: z.string().min(1).optional(),
    projectId: z.string().min(1).max(200).optional(),
    threadId: z.string().min(1).max(200).optional(),
    purpose: z.literal("autopilot").optional(),
    mintedAt: z.number().int().nonnegative(),
    lastUsedAt: z.number().int().nonnegative().nullable(),
    previous: z.array(priorHubTokenSchema),
  })
  .strict().refine(value => value.purpose === undefined || value.projectId !== undefined, "Purpose requires a project binding");
type StoredHubToken = z.infer<typeof storedHubTokenSchema>;

const routedThreadSchema = z
  .object({
    hostId: z.string().min(1),
    routedAt: z.number().int().nonnegative(),
  })
  .strict();
export type RoutedThread = z.infer<typeof routedThreadSchema> & {
  threadId: string;
};

export class AccountStore {
  private mutationLock: Promise<void> | null = null;

  constructor(
    private readonly kv: PoolKvStorage,
    private readonly secretsDir: string,
  ) {}

  async initialize(): Promise<void> {
    await fs.mkdir(this.secretsDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.secretsDir, 0o700);
  }

  async list(): Promise<Account[]> {
    const value = await this.kv.get(ACCOUNTS_KEY);
    if (value === undefined) return [];
    return accountsSchema.parse(value);
  }

  async get(id: string): Promise<Account | null> {
    return (await this.list()).find((account) => account.id === id) ?? null;
  }

  async add(
    input: Omit<
      Account,
      "id" | "createdAt" | "lastUsedAt" | "lastUsedHostId" | "role" | "cap" | "autopilotAllowed"
    > & {autopilotAllowed?: boolean},
    secret: AccountSecret,
  ): Promise<Account> {
    return this.serialized(async () => {
      const account = accountSchema.parse({
        ...input,
        id: randomUUID(),
        createdAt: Date.now(),
        lastUsedAt: null,
        lastUsedHostId: null,
      });
      await this.writeSecret(account.id, secret);
      try {
        const accounts = await this.list();
        accounts.push(account);
        await this.kv.set(ACCOUNTS_KEY, accounts);
      } catch (error) {
        await fs.rm(this.accountSecretPath(account.id), { force: true });
        throw error;
      }
      return account;
    });
  }

  async remove(id: string): Promise<boolean> {
    return this.serialized(async () => {
      const accounts = await this.list();
      const next = accounts.filter((account) => account.id !== id);
      if (next.length === accounts.length) return false;
      await this.kv.set(ACCOUNTS_KEY, next);
      await fs.rm(this.accountSecretPath(id), { force: true });
      return true;
    });
  }

  async setEnabled(id: string, enabled: boolean): Promise<Account | null> {
    return this.update(id, (account) => ({ ...account, enabled }));
  }

  async setProjects(id: string, projects: Account["projects"], expected?: Account["projects"] | null): Promise<Account | null> {
    return this.update(id, account => {
      if (expected !== undefined && JSON.stringify(account.projects ?? null) !== JSON.stringify(expected)) {
        throw new Error("Project settings changed; refresh before saving.");
      }
      return { ...account, projects };
    });
  }

  async setPolicy(id: string, policy: Account["policy"]): Promise<Account | null> {
    return this.update(id, account => ({ ...account, policy }));
  }

  async setPriority(id: string, priority: number): Promise<Account | null> {
    return this.update(id, (account) => ({ ...account, priority }));
  }

  async setRole(id: string, role: Account["role"]): Promise<Account | null> {
    return this.update(id, (account) => ({ ...account, role }));
  }

  async setDrainOnce(id: string, enabled: boolean): Promise<Account | null> {
    return this.update(id, (account) => ({
      ...account, drainOnce: enabled, drainGeneration: enabled ? randomUUID() : null,
    }));
  }

  async finishDrain(account: Account): Promise<Account | null> {
    return this.update(account.id, (current) =>
      current.drainOnce && current.drainGeneration === account.drainGeneration
        ? { ...current, drainOnce: false, drainGeneration: null }
        : current,
    );
  }

  async setCap(id: string, cap: Account["cap"]): Promise<Account | null> {
    return this.update(id, (account) => ({ ...account, cap }));
  }

  /** Run synchronous admission/dispatch against a snapshot protected from metadata writes.
   * Wrap the result so a returned network promise does not retain the mutation lock.
   */
  async withSnapshot<T>(action: (accounts: Account[]) => T): Promise<{value:T}> {
    return this.serialized(async () => ({value: action(await this.list())}));
  }

  async setAutopilotAllowed(id: string, allowed: boolean, expectedAllowed: boolean): Promise<Account | null> {
    z.boolean().parse(allowed);
    z.boolean().parse(expectedAllowed);
    return this.update(id, account => {
      if (account.autopilotAllowed !== expectedAllowed) throw Error('Account permission changed; refresh before saving.');
      return { ...account, autopilotAllowed: allowed };
    });
  }

  async setEmail(id: string, email: string | null, expectedEmail?:string|null): Promise<Account | null> {
    const parsed=z.string().trim().email().max(254).nullable().parse(email);
    return this.update(id, account => {
      if(account.kind==='oauth')throw Error('OAuth email is supplied by the provider.');
      if(expectedEmail!==undefined&&account.email!==expectedEmail)throw Error('Account email changed; refresh before saving.');
      return {...account,email:parsed};
    });
  }

  async reorder(provider: PoolProvider, accountIds: string[]): Promise<void> {
    return this.serialized(async () => {
      const accounts = await this.list();
      const current = accounts.filter(
        (account) => account.provider === provider,
      );
      const positions = new Map(accountIds.map((id, index) => [id, index]));
      if (
        positions.size !== accountIds.length ||
        current.length !== positions.size ||
        current.some((account) => !positions.has(account.id))
      ) {
        throw new Error(
          "Include every account for this provider exactly once. Refresh the account list and try again.",
        );
      }
      await this.kv.set(
        ACCOUNTS_KEY,
        accounts.map((account) => {
          const position = positions.get(account.id);
          return position === undefined
            ? account
            : { ...account, priority: position + 1 };
        }),
      );
    });
  }

  async recordUsed(
    id: string,
    lastUsedAt: number,
    lastUsedHostId: string,
  ): Promise<boolean> {
    return this.serialized(async () => {
      const accounts = await this.list();
      const index = accounts.findIndex((account) => account.id === id);
      const current = accounts[index];
      if (index < 0 || current === undefined) return false;
      if (
        current.lastUsedAt !== null &&
        current.lastUsedHostId === lastUsedHostId &&
        lastUsedAt - current.lastUsedAt < ACCOUNT_LAST_USED_PERSIST_MS
      ) {
        return false;
      }
      accounts[index] = accountSchema.parse({
        ...current,
        lastUsedAt,
        lastUsedHostId,
      });
      await this.kv.set(ACCOUNTS_KEY, accounts);
      return true;
    });
  }

  async setAccountUuid(
    id: string,
    accountUuid: string,
  ): Promise<Account | null> {
    return this.update(id, (account) => ({ ...account, accountUuid }));
  }

  private async update(
    id: string,
    change: (account: Account) => Account,
  ): Promise<Account | null> {
    return this.serialized(async () => {
      const accounts = await this.list();
      const index = accounts.findIndex((account) => account.id === id);
      const current = accounts[index];
      if (index < 0 || current === undefined) return null;
      const updated = accountSchema.parse(change(current));
      accounts[index] = updated;
      await this.kv.set(ACCOUNTS_KEY, accounts);
      return updated;
    });
  }

  async readSecret(id: string): Promise<AccountSecret> {
    const parsed = JSON.parse(
      await fs.readFile(this.accountSecretPath(id), "utf8"),
    );
    return accountSecretSchema.parse(parsed);
  }

  async replaceClaudeAuthorization(
    id: string,
    identity: { email: string | null; accountUuid: string | null; subscriptionType: string | null; rateLimitTier: string | null },
    secret: AccountSecret,
  ): Promise<Account> {
    return this.serialized(async () => {
      const accounts = await this.list();
      const index = accounts.findIndex(account => account.id === id);
      const account = accounts[index];
      if (!account || account.provider !== "claude" || account.kind !== "oauth")
        throw new Error("Claude OAuth account no longer exists.");
      const matches = account.accountUuid !== null
        ? account.accountUuid === identity.accountUuid
        : account.email !== null && identity.email !== null && account.email.toLowerCase() === identity.email.toLowerCase();
      if (!matches)
        throw new Error("Signed in to a different account. Sign in with the selected subscription.");
      const updated = accountSchema.parse({
        ...account,
        email: identity.email,
        accountUuid: identity.accountUuid,
        subscriptionType: identity.subscriptionType,
        rateLimitTier: identity.rateLimitTier,
      });
      const previousSecret = await this.readSecret(id);
      try {
        await this.writeSecret(id, secret);
        accounts[index] = updated;
        await this.kv.set(ACCOUNTS_KEY, accounts);
      } catch (error) {
        try {
          await this.writeSecret(id, previousSecret);
        } catch {
          throw new Error("Could not save or restore authorization. Check storage and sign in again.");
        }
        throw error;
      }
      return updated;
    });
  }

  async replaceCodexAuthorization(
    id: string,
    identity: { accountId: string; email: string | null },
    secret: AccountSecret,
  ): Promise<Account> {
    return this.serialized(async () => {
      const accounts = await this.list();
      const index = accounts.findIndex(account => account.id === id);
      const account = accounts[index];
      if (!account || account.provider !== "codex" || account.kind !== "oauth" ||
          !account.codexAccountId)
        throw new Error("Codex OAuth account no longer exists.");
      // Compare the verified account identity, not just the editable email.
      if (account.codexAccountId !== identity.accountId)
        throw new Error("Codex authorization belongs to a different ChatGPT account.");
      const updated = accountSchema.parse({ ...account, email: identity.email });
      const previousSecret = await this.readSecret(id);
      try {
        await this.writeSecret(id, secret);
        accounts[index] = updated;
        await this.kv.set(ACCOUNTS_KEY, accounts);
      } catch (error) {
        try { await this.writeSecret(id, previousSecret); }
        catch { throw new Error("Codex authorization persistence and rollback failed; check storage."); }
        throw error;
      }
      return updated;
    });
  }

  async writeSecret(id: string, secret: AccountSecret): Promise<void> {
    await this.initialize();
    const value = `${JSON.stringify(accountSecretSchema.parse(secret))}\n`;
    const destination = this.accountSecretPath(id);
    const temporary = `${destination}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, value, { encoding: "utf8", mode: 0o600 });
    await fs.rename(temporary, destination);
    await fs.chmod(destination, 0o600);
  }

  private accountSecretPath(id: string): string {
    z.string().uuid().parse(id);
    return path.join(this.secretsDir, `account-${id}.json`);
  }

  private async serialized<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.mutationLock ?? Promise.resolve();
    let release = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.mutationLock = tail;
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.mutationLock === tail) this.mutationLock = null;
    }
  }
}

export class HubTokenStore {
  private readonly hostLocks = new Map<string, Promise<void>>();
  private readonly groupLocks = new Map<string, Promise<void>>();
  private readonly tokens = new Map<string, StoredHubToken>();
  private readonly persistedLastUsedAt = new Map<string, number | null>();
  private readonly tokenIndex = new Map<string, string>();
  private initialization: Promise<void> | null = null;

  constructor(
    private readonly secretsDir: string,
    private readonly now: () => number = Date.now,
  ) {}

  async initialize(): Promise<void> {
    this.initialization ??= this.load();
    await this.initialization;
  }

  private async load(): Promise<void> {
    await fs.mkdir(this.secretsDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.secretsDir, 0o700);
    await fs.rm(path.join(this.secretsDir, "hub-key"), { force: true });
    const names = await fs.readdir(this.secretsDir);
    for (const name of names) {
      if ((!name.startsWith(HUB_TOKEN_PREFIX) && !name.startsWith(THREAD_TOKEN_PREFIX)) || !name.endsWith(".json"))
        continue;
      const token = storedHubTokenSchema.parse(
        JSON.parse(await fs.readFile(path.join(this.secretsDir, name), "utf8")),
      );
      this.cacheToken(token);
      this.persistedLastUsedAt.set(token.hostId, token.lastUsedAt);
    }
  }

  async forHost(hostId: string): Promise<string> {
    await this.initialize();
    return this.serialized(hostId, () => this.forHostRecord(hostId), this.groupLocks);
  }

  private async forHostRecord(hostId: string): Promise<string> {
    return this.serialized(hostId, async () => {
      const existing = this.read(hostId);
      if (existing !== null) return existing.value;
      const created = this.create(hostId);
      await this.write(hostId, created);
      return created.value;
    });
  }

  async forProject(hostId: string, projectId: string | null): Promise<string> {
    if (projectId === null) return this.forHost(hostId);
    const key = `scope_${createHash("sha256").update(JSON.stringify([hostId, projectId])).digest("hex")}`;
    await this.initialize();
    return this.serialized(hostId, async () => {
      await this.forHostRecord(hostId);
      return this.serialized(key, async () => {
        const existing = this.read(key);
        if (existing !== null) return existing.value;
        const token = storedHubTokenSchema.parse({ ...this.create(key), machineHostId: hostId, projectId });
        await this.write(key, token);
        return token.value;
      });
    }, this.groupLocks);
  }

  /** Operator-issued identity; neither the name nor request fields grant purpose. */
  async forIssuedClient(hostId: string, projectId: string | null, purpose?: "autopilot"): Promise<string> {
    if (purpose !== undefined) z.literal("autopilot").parse(purpose);
    if (purpose === "autopilot" && projectId === null) throw Error('Autopilot clients require a project binding.');
    if (projectId !== null) z.string().min(1).max(200).parse(projectId);
    await this.initialize();
    return this.serialized(hostId, () => this.serialized(hostId, async () => {
      const all = this.readAll().filter(token => token.hostId === hostId || token.machineHostId === hostId);
      // Older project credentials also have a base host record. That record is not their authority.
      const scoped = all.filter(token => token.machineHostId === hostId);
      const issued = scoped.length ? scoped : all;
      if (issued.some(token => (token.projectId ?? null) !== projectId || token.purpose !== purpose)) {
        throw Error('Client binding differs; revoke before issuing a new identity.');
      }
      if (issued.length) return issued[0]!.value;
      const value = storedHubTokenSchema.parse({ ...this.create(hostId), ...(projectId === null ? {} : {projectId}), ...(purpose ? {purpose} : {}) });
      await this.write(hostId, value);
      return value.value;
    }), this.groupLocks);
  }

  async forThread(hostId: string, projectId: string | null, threadId: string): Promise<string> {
    const thread=z.string().min(1).max(200).parse(threadId);
    const key=`thread_scope_${createHash('sha256').update(JSON.stringify([hostId,projectId,thread])).digest('hex')}`;
    await this.initialize();
    return this.serialized(hostId,async()=>{
      await this.forHostRecord(hostId);
      return this.serialized(key,async()=>{
        const existing=this.read(key);
        if(existing!==null)return existing.value;
        const token=storedHubTokenSchema.parse({...this.create(key),machineHostId:hostId,...(projectId===null?{}:{projectId}),threadId:thread});
        await this.write(key,token);return token.value;
      });
    },this.groupLocks);
  }

  async projectForToken(presented: string | null): Promise<string | null> {
    if (presented === null) return null;
    await this.initialize();
    const key=this.tokenIndex.get(this.tokenDigest(presented));
    const token=key?this.read(key):null;
    return token&&matchesStoredToken(token,presented,this.now())?token.projectId??null:null;
  }

  async rotate(hostId: string): Promise<HubTokenSummary> {
    await this.initialize();
    return this.serialized(hostId, async () => {
      const keys = this.readAll().filter(token => token.machineHostId === hostId).map(token => token.hostId);
      for (const key of keys) await this.rotateOne(key);
      return this.rotateOne(hostId);
    }, this.groupLocks);
  }

  private async rotateOne(hostId: string): Promise<HubTokenSummary> {
    await this.initialize();
    return this.serialized(hostId, async () => {
      const current = this.read(hostId);
      const now = this.now();
      const next = { ...this.create(hostId), ...(current ? {projectId:current.projectId,purpose:current.purpose} : {}), ...(current?.machineHostId ? { machineHostId: current.machineHostId, projectId: current.projectId,threadId:current.threadId } : {}) };
      if (current !== null) {
        next.previous = [
          { value: current.value, expiresAt: now + HUB_TOKEN_GRACE_MS },
          ...current.previous.filter((token) => token.expiresAt > now),
        ];
      }
      await this.write(hostId, next);
      return this.summary(next);
    });
  }

  async authenticate(presented: string | null): Promise<string | null> {
    return (await this.authenticateContext(presented))?.hostId ?? null;
  }

  /** Inspect only already-initialized state; never load, prune or update usage. */
  async inspectContext(presented: string | null): Promise<{ hostId: string; projectId: string | null; threadId?:string; purpose?:"autopilot" } | null> {
    if (presented === null || this.initialization === null) return null;
    await this.initialization;
    const key = this.tokenIndex.get(this.tokenDigest(presented));
    const token = key === undefined ? null : this.tokens.get(key) ?? null;
    if (token === null || !matchesStoredToken(token, presented, this.now())) return null;
    return { hostId: token.machineHostId ?? token.hostId, projectId: token.projectId ?? null, ...(token.threadId ? { threadId: token.threadId } : {}), ...(token.purpose ? {purpose:token.purpose} : {}) };
  }

  async authenticateContext(presented: string | null): Promise<{ hostId: string; projectId: string | null; threadId?:string; purpose?:"autopilot" } | null> {
    if (presented === null) return null;
    await this.initialize();
    const matchedHostId=this.tokenIndex.get(this.tokenDigest(presented));
    if (matchedHostId === undefined) return null;
    return this.serialized(matchedHostId, async () => {
      const matched = this.read(matchedHostId);
      if (
        matched === null ||
        !matchesStoredToken(matched, presented, this.now())
      )
        return null;
      const usedAt = this.now();
      const next = storedHubTokenSchema.parse({
        ...matched,
        lastUsedAt: usedAt,
        previous: matched.previous.filter((token) => token.expiresAt > usedAt),
      });
      const persistedAt = this.persistedLastUsedAt.get(matched.hostId) ?? null;
      if (
        persistedAt === null ||
        usedAt - persistedAt >= HUB_TOKEN_LAST_USED_PERSIST_MS
      ) {
        await this.write(matched.hostId, next);
      } else {
        this.cacheToken(next);
      }
      return { hostId: matched.machineHostId ?? matched.hostId, projectId: matched.projectId ?? null,...(matched.threadId?{threadId:matched.threadId}:{}),...(matched.purpose?{purpose:matched.purpose}:{}) };
    });
  }

  async list(): Promise<HubTokenSummary[]> {
    await this.initialize();
    return this.readAll()
      .filter(token => !token.machineHostId)
      .map(token => this.summary({ ...token, lastUsedAt: this.readAll()
        .filter(scoped => scoped.machineHostId === token.hostId)
        .reduce<number | null>((last, scoped) => scoped.lastUsedAt === null ? last : Math.max(last ?? 0, scoped.lastUsedAt), token.lastUsedAt) }))
      .sort((left, right) => left.hostId.localeCompare(right.hostId));
  }

  async prune(hostIds: readonly string[]): Promise<void> {
    await this.initialize();
    const enrolled = new Set(hostIds);
    const stale = new Set(this.readAll().map(token => token.machineHostId ?? token.hostId).filter(hostId => !enrolled.has(hostId)));
    await Promise.all([...stale].map(hostId => this.remove(hostId)));
  }

  async remove(hostId: string): Promise<void> {
    await this.initialize();
    await this.serialized(hostId, async () => {
      for (const scoped of this.readAll().filter(token => token.machineHostId === hostId)) await this.removeRecord(scoped.hostId);
      await this.removeRecord(hostId);
    }, this.groupLocks);
  }

  private async removeRecord(hostId: string): Promise<void> {
    await this.serialized(hostId, async () => {
      await fs.rm(this.tokenPath(hostId), { force: true });
      const old=this.tokens.get(hostId);
      if(old)for(const value of [old.value,...old.previous.map(item=>item.value)])this.tokenIndex.delete(this.tokenDigest(value));
      this.tokens.delete(hostId);
      this.persistedLastUsedAt.delete(hostId);
    });
  }

  private create(hostId: string): StoredHubToken {
    return storedHubTokenSchema.parse({
      hostId,
      value: randomBytes(32).toString("base64url"),
      mintedAt: this.now(),
      lastUsedAt: null,
      previous: [],
    });
  }

  private summary(token: StoredHubToken): HubTokenSummary {
    return hubTokenSummarySchema.parse({
      hostId: token.hostId,
      hostName: null,
      mintedAt: token.mintedAt,
      lastUsedAt: token.lastUsedAt,
    });
  }

  private read(hostId: string): StoredHubToken | null {
    const token = this.tokens.get(hostId);
    if (token === undefined) return null;
    const previous = token.previous.filter(
      (candidate) => candidate.expiresAt > this.now(),
    );
    if (previous.length === token.previous.length) return token;
    const pruned = storedHubTokenSchema.parse({ ...token, previous });
    this.cacheToken(pruned);
    return pruned;
  }

  private readAll(): StoredHubToken[] {
    return [...this.tokens.keys()].flatMap((hostId) => {
      const token = this.read(hostId);
      return token === null ? [] : [token];
    });
  }

  private tokenDigest(value:string):string{return createHash('sha256').update(value).digest('hex');}

  // Request authentication is independent of the number of historical threads.
  // Keep rotation grace values indexed; matching still checks their expiry and
  // compares the stored secret inside the per-record serialization lock.
  private cacheToken(token:StoredHubToken):void{
    const old=this.tokens.get(token.hostId);
    if(old)for(const value of [old.value,...old.previous.map(item=>item.value)])this.tokenIndex.delete(this.tokenDigest(value));
    this.tokens.set(token.hostId,token);
    for(const value of [token.value,...token.previous.map(item=>item.value)])this.tokenIndex.set(this.tokenDigest(value),token.hostId);
  }

  private async write(hostId: string, token: StoredHubToken): Promise<void> {
    await this.initialize();
    const destination = this.tokenPath(hostId);
    const temporary = `${destination}.${randomUUID()}.tmp`;
    await this.writeFile(temporary, token);
    await fs.rename(temporary, destination);
    await fs.chmod(destination, 0o600);
    this.cacheToken(token);
    this.persistedLastUsedAt.set(hostId, token.lastUsedAt);
  }

  private async writeFile(file: string, token: StoredHubToken): Promise<void> {
    await fs.writeFile(
      file,
      `${JSON.stringify(storedHubTokenSchema.parse(token))}\n`,
      {
        encoding: "utf8",
        mode: 0o600,
      },
    );
  }

  private tokenPath(hostId: string): string {
    const safeHostId = z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/u)
      .parse(hostId);
    const prefix=hostId.startsWith('thread_scope_')?THREAD_TOKEN_PREFIX:HUB_TOKEN_PREFIX;
    return path.join(this.secretsDir, `${prefix}${safeHostId}.json`);
  }

  private async serialized<T>(
    hostId: string,
    action: () => Promise<T>,
    locks = this.hostLocks,
  ): Promise<T> {
    const previous = locks.get(hostId) ?? Promise.resolve();
    let release = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    locks.set(hostId, tail);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (locks.get(hostId) === tail) locks.delete(hostId);
    }
  }
}

function matchesStoredToken(
  token: StoredHubToken,
  presented: string,
  now: number,
): boolean {
  const currentMatches = safeTokenEqual(presented, token.value);
  let previousMatches = false;
  for (const previous of token.previous) {
    const equal = safeTokenEqual(presented, previous.value);
    if (previous.expiresAt > now && equal) previousMatches = true;
  }
  return currentMatches || previousMatches;
}

export class RoutingStore {
  constructor(
    private readonly kv: PoolKvStorage,
    private readonly now: () => number = Date.now,
  ) {}

  async isBypassed(threadId: string): Promise<boolean> {
    return (await this.kv.get(this.bypassKey(threadId))) === true;
  }

  async isProviderEnabled(provider: PoolProvider): Promise<boolean> {
    return (await this.kv.get(`routing.${provider}`)) !== false;
  }

  async setProviderEnabled(
    provider: PoolProvider,
    enabled: boolean,
  ): Promise<void> {
    await this.kv.set(`routing.${provider}`, enabled);
  }

  async setBypassed(threadId: string, bypassed: boolean): Promise<void> {
    if (bypassed) await this.kv.set(this.bypassKey(threadId), true);
    else await this.kv.delete(this.bypassKey(threadId));
  }

  async recordRouted(threadId: string, hostId: string): Promise<void> {
    await this.kv.set(this.routedKey(threadId), {
      hostId,
      routedAt: this.now(),
    });
  }

  async listRoutedSince(cutoff: number): Promise<RoutedThread[]> {
    const routed: RoutedThread[] = [];
    for (const key of await this.kv.list("routed:")) {
      const value = routedThreadSchema.parse(await this.kv.get(key));
      if (value.routedAt < cutoff) {
        await this.kv.delete(key);
        continue;
      }
      routed.push({ threadId: key.slice("routed:".length), ...value });
    }
    return routed;
  }

  private bypassKey(threadId: string): string {
    return `bypass:${z.string().min(1).parse(threadId)}`;
  }

  private routedKey(threadId: string): string {
    return `routed:${z.string().min(1).parse(threadId)}`;
  }
}

function safeTokenEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return (
    leftBytes.length === rightBytes.length &&
    timingSafeEqual(leftBytes, rightBytes)
  );
}

const quotaRowSchema = z
  .object({
    account_id: z.string().uuid(),
    five_hour_utilization: z.number().nullable(),
    five_hour_reset_at: z.number().int().nullable(),
    five_hour_status: z.string().nullable(),
    seven_day_utilization: z.number().nullable(),
    seven_day_reset_at: z.number().int().nullable(),
    seven_day_status: z.string().nullable(),
    representative_claim: z.string().nullable(),
    bucket_exhaustion_json: z.string(),
    family_weekly_json: z.string(),
    limit_windows_json: z.string(),
    codex_usage_evidence_json: z.string().nullable().optional(),
    zai_usage_evidence_json: z.string().nullable().optional(),
    provider_budget_evidence_json: z.string().nullable().optional(),
    observed_at: z.number().int().nullable(),
    held_until: z.number().int().nullable(),
    error: z.string().nullable(),
  })
  .strict();

const EMPTY_QUOTA = {
  fiveHourUtilization: null,
  fiveHourResetAt: null,
  fiveHourStatus: null,
  sevenDayUtilization: null,
  sevenDayResetAt: null,
  sevenDayStatus: null,
  representativeClaim: null,
  familyWeekly: EMPTY_FAMILY_WEEKLY,
  limitWindows: [],
  observedAt: null,
  heldUntil: null,
  error: null,
};

// Older installs saved localized authentication errors until the next sign-in.
// Keep the error code and OAuth diagnostics without rewriting unrelated provider text.
function storedAccountError(error: string | null): string | null {
  if (!error || !/\p{Script=Cyrillic}/u.test(error)) return error;
  if (error.startsWith("[API_KEY_EXPIRED] ")) return apiKeyMessage(true);
  if (error.startsWith("[API_KEY_REJECTED] ")) return apiKeyMessage(false);
  if (error.startsWith("[OAUTH_REAUTH_REQUIRED] "))
    return error.replace(/[\p{Script=Cyrillic} ]+ \/ Sign in again\./u, " Sign in again.");
  return error;
}

export class QuotaStore {
  constructor(private readonly db: Database.Database, private readonly now = Date.now) {}

  resetCredits(accountId: string): ResetCredits | null {
    const row = this.db.prepare("SELECT credits_json FROM pool_reset_credits WHERE account_id = ?")
      .get(accountId) as { credits_json: string } | undefined;
    return row === undefined ? null : resetCreditsSchema.parse(JSON.parse(row.credits_json));
  }

  putResetCredits(accountId: string, credits: ResetCredits): void {
    this.db.prepare(`INSERT INTO pool_reset_credits (account_id, credits_json)
      VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET credits_json = excluded.credits_json`)
      .run(accountId, JSON.stringify(resetCreditsSchema.parse(credits)));
  }

  clearResetCredits(accountId: string): void {
    this.db.prepare("DELETE FROM pool_reset_credits WHERE account_id = ?").run(accountId);
  }

  successfulRequests(accountId: string): number {
    const row = this.db
      .prepare("SELECT successful_requests FROM pool_account_requests WHERE account_id = ?")
      .get(accountId) as { successful_requests: number } | undefined;
    return row?.successful_requests ?? 0;
  }

  recordSuccessfulRequest(accountId: string): void {
    this.db.prepare(`INSERT INTO pool_account_requests (account_id, successful_requests)
      VALUES (?, 1) ON CONFLICT(account_id) DO UPDATE
      SET successful_requests = successful_requests + 1`).run(accountId);
  }

  get(accountId: string): AccountQuota {
    const row = quotaRowSchema
      .optional()
      .parse(
        this.db
          .prepare("SELECT * FROM account_quota WHERE account_id = ?")
          .get(accountId),
      );
    if (row === undefined) {
      return quotaSchema.parse({ accountId, ...EMPTY_QUOTA });
    }
    return quotaSchema.parse({
      accountId: row.account_id,
      fiveHourUtilization: row.five_hour_utilization,
      fiveHourResetAt: row.five_hour_reset_at,
      fiveHourStatus: row.five_hour_status,
      sevenDayUtilization: row.seven_day_utilization,
      sevenDayResetAt: row.seven_day_reset_at,
      sevenDayStatus: row.seven_day_status,
      representativeClaim: row.representative_claim,
      familyWeekly: JSON.parse(row.family_weekly_json),
      limitWindows: JSON.parse(row.limit_windows_json),
      ...(row.codex_usage_evidence_json == null ? {} : { codexUsageEvidence: JSON.parse(row.codex_usage_evidence_json) }),
      ...(row.zai_usage_evidence_json == null ? {} : { zaiUsageEvidence: JSON.parse(row.zai_usage_evidence_json) }),
      ...(row.provider_budget_evidence_json == null ? {} : { providerBudgetEvidence: JSON.parse(row.provider_budget_evidence_json) }),
      observedAt: row.observed_at,
      heldUntil: row.held_until,
      error: storedAccountError(row.error),
    });
  }

  put(quota: AccountQuota): void {
    const value = quotaSchema.parse(quota);
    this.db
      .prepare(
        `INSERT INTO account_quota (
          account_id, five_hour_utilization, five_hour_reset_at,
          five_hour_status, seven_day_utilization, seven_day_reset_at,
          seven_day_status, representative_claim, bucket_exhaustion_json,
          family_weekly_json, limit_windows_json, observed_at, held_until, error, codex_usage_evidence_json, zai_usage_evidence_json, provider_budget_evidence_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id) DO UPDATE SET
          five_hour_utilization = excluded.five_hour_utilization,
          five_hour_reset_at = excluded.five_hour_reset_at,
          five_hour_status = excluded.five_hour_status,
          seven_day_utilization = excluded.seven_day_utilization,
          seven_day_reset_at = excluded.seven_day_reset_at,
          seven_day_status = excluded.seven_day_status,
          representative_claim = excluded.representative_claim,
          family_weekly_json = excluded.family_weekly_json,
          limit_windows_json = excluded.limit_windows_json,
          observed_at = excluded.observed_at,
          held_until = CASE WHEN account_quota.held_until > ?
            THEN MAX(account_quota.held_until, COALESCE(excluded.held_until, 0))
            ELSE excluded.held_until END,
          error = excluded.error,
          codex_usage_evidence_json = excluded.codex_usage_evidence_json,
          zai_usage_evidence_json = excluded.zai_usage_evidence_json,
          provider_budget_evidence_json = excluded.provider_budget_evidence_json`,
      )
      .run(
        value.accountId,
        value.fiveHourUtilization,
        value.fiveHourResetAt,
        value.fiveHourStatus,
        value.sevenDayUtilization,
        value.sevenDayResetAt,
        value.sevenDayStatus,
        value.representativeClaim,
        JSON.stringify(value.familyWeekly),
        JSON.stringify(value.limitWindows),
        value.observedAt,
        value.heldUntil,
        value.error,
        value.codexUsageEvidence === undefined ? null : JSON.stringify(value.codexUsageEvidence),
        value.zaiUsageEvidence === undefined ? null : JSON.stringify(value.zaiUsageEvidence),
        value.providerBudgetEvidence === undefined ? null : JSON.stringify(value.providerBudgetEvidence),
        this.now(),
      );
  }

  remove(accountId: string): void {
    this.db
      .prepare("DELETE FROM account_quota WHERE account_id = ?")
      .run(accountId);
    this.db.prepare("DELETE FROM pool_account_requests WHERE account_id = ?").run(accountId);
    this.clearResetCredits(accountId);
  }
}

const affinityRowSchema = z.object({
  affinity_key: z.string(),
  account_id: z.string().uuid(),
  last_used_at: z.number().int(),
});

const activeAccountRowSchema = z.object({
  provider: providerSchema,
  account_id: z.string().uuid(),
});

export interface AccountBinding {
  accountId: string;
  lastUsedAt: number;
}

export class PoolAffinityStore {
  constructor(private readonly db: Database.Database) {}

  recordObservation(key: string, accountId: string, now: number): void {
    this.db.prepare(`INSERT INTO pool_observation (affinity_key, account_id, last_used_at) VALUES (?, ?, ?)
      ON CONFLICT(affinity_key) DO UPDATE SET account_id = excluded.account_id, last_used_at = excluded.last_used_at`).run(key, accountId, now);
    this.db.prepare(`DELETE FROM pool_observation WHERE affinity_key NOT IN (SELECT affinity_key FROM pool_observation ORDER BY last_used_at DESC LIMIT 4096)`).run();
  }

  observation(key: string): AccountBinding | null {
    const row = this.db.prepare("SELECT * FROM pool_observation WHERE affinity_key = ?").get(key);
    if (row === undefined) return null;
    const parsed = affinityRowSchema.parse(row);
    return { accountId: parsed.account_id, lastUsedAt: parsed.last_used_at };
  }

  loadBindings(since: number, limit: number): Map<string, AccountBinding> {
    this.db
      .prepare("DELETE FROM pool_affinity WHERE last_used_at <= ?")
      .run(since);
    this.db
      .prepare(
        `DELETE FROM pool_affinity WHERE affinity_key NOT IN (
        SELECT affinity_key FROM pool_affinity ORDER BY last_used_at DESC, rowid DESC LIMIT ?
      )`,
      )
      .run(limit);
    return new Map(
      z
        .array(affinityRowSchema)
        .parse(
          this.db
            .prepare("SELECT * FROM pool_affinity ORDER BY last_used_at, rowid")
            .all(),
        )
        .map((row) => [
          row.affinity_key,
          { accountId: row.account_id, lastUsedAt: row.last_used_at },
        ]),
    );
  }

  loadActiveAccounts(): Map<PoolProvider, { accountId: string }> {
    return new Map(
      z
        .array(activeAccountRowSchema)
        .parse(this.db.prepare("SELECT * FROM pool_active_account").all())
        .map((row) => [row.provider, { accountId: row.account_id }]),
    );
  }

  loadProjectActiveAccounts(): Map<string, { accountId: string }> {
    const rows = z.array(z.object({ provider: providerSchema, project_id: z.string(), account_id: z.string().uuid() }))
      .parse(this.db.prepare("SELECT * FROM pool_project_active_account").all());
    return new Map(rows.map(row => [`${row.provider}:${row.project_id}`, { accountId: row.account_id }]));
  }

  putProjectActiveAccount(provider: PoolProvider, projectId: string, accountId: string): void {
    this.db.prepare(`INSERT INTO pool_project_active_account (provider, project_id, account_id) VALUES (?, ?, ?)
      ON CONFLICT(provider, project_id) DO UPDATE SET account_id = excluded.account_id`).run(provider, projectId, accountId);
  }

  putBinding(key: string, binding: AccountBinding): void {
    this.db
      .prepare(
        `INSERT INTO pool_affinity (affinity_key, account_id, last_used_at) VALUES (?, ?, ?)
       ON CONFLICT(affinity_key) DO UPDATE SET account_id = excluded.account_id, last_used_at = excluded.last_used_at`,
      )
      .run(key, binding.accountId, binding.lastUsedAt);
  }

  removeBinding(key: string): void {
    this.db
      .prepare("DELETE FROM pool_affinity WHERE affinity_key = ?")
      .run(key);
  }

  putActiveAccount(provider: PoolProvider, accountId: string): void {
    this.db
      .prepare(
        `INSERT INTO pool_active_account (provider, account_id) VALUES (?, ?)
       ON CONFLICT(provider) DO UPDATE SET account_id = excluded.account_id`,
      )
      .run(provider, accountId);
  }
}

export const QUOTA_MIGRATIONS = [
  `CREATE TABLE account_quota (
    account_id TEXT PRIMARY KEY,
    five_hour_utilization REAL,
    five_hour_reset_at INTEGER,
    five_hour_status TEXT,
    seven_day_utilization REAL,
    seven_day_reset_at INTEGER,
    seven_day_status TEXT,
    representative_claim TEXT,
    bucket_exhaustion_json TEXT NOT NULL DEFAULT '{}',
    observed_at INTEGER,
    held_until INTEGER,
    error TEXT
  )`,
  `ALTER TABLE account_quota ADD COLUMN family_weekly_json TEXT NOT NULL DEFAULT '{"fable":null,"sonnet":null,"opus":null,"haiku":null,"other":null}'`,
  `ALTER TABLE account_quota ADD COLUMN limit_windows_json TEXT NOT NULL DEFAULT '[]'`,
  `CREATE TABLE pool_affinity (
    affinity_key TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    last_used_at INTEGER NOT NULL
  );
  CREATE TABLE pool_active_account (
    provider TEXT PRIMARY KEY,
    account_id TEXT NOT NULL
  )`,
  `CREATE TABLE pool_observation (
    affinity_key TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    last_used_at INTEGER NOT NULL
  ); INSERT INTO pool_observation SELECT * FROM pool_affinity;`,
  `CREATE TABLE pool_account_requests (
    account_id TEXT PRIMARY KEY,
    successful_requests INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE pool_reset_credits (
    account_id TEXT PRIMARY KEY,
    credits_json TEXT NOT NULL
  )`,
  `CREATE TABLE pool_project_active_account (
    provider TEXT NOT NULL, project_id TEXT NOT NULL, account_id TEXT NOT NULL,
    PRIMARY KEY(provider, project_id)
  )`,
  `ALTER TABLE account_quota ADD COLUMN codex_usage_evidence_json TEXT`,
  `ALTER TABLE account_quota ADD COLUMN zai_usage_evidence_json TEXT`,
  `ALTER TABLE account_quota ADD COLUMN provider_budget_evidence_json TEXT`,
  `CREATE TABLE egress_pins (
    session_key TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    profile_id TEXT NOT NULL,
    profile_version INTEGER NOT NULL
  );
  CREATE TABLE egress_unassigned (
    session_key TEXT NOT NULL,
    account_id TEXT NOT NULL,
    PRIMARY KEY (session_key, account_id)
  )`,
];
