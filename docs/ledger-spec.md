# Ledger specification: `tg-ledger/1`

This document is the normative spec for the SudoWall ledger. A third party should be able to write an independent verifier from it alone. "MUST", "SHOULD" and "MAY" are used as in RFC 2119.

## 1. What it guarantees, and what it does not

**Guarantee.** Suppose an attacker modifies, deletes, inserts or reorders any entry covered by a signed checkpoint, and does not hold the signing key. Verification will then fail, and it reports the first bad sequence number.

**Not guaranteed:**

- **Entries after the last checkpoint.** They are hash-chained but unsigned. Someone with write access to the file can truncate them or rewrite them consistently. Checkpoints are frequent (default every 256 entries or 60 s) to keep this window short.
- **Rollback without an anchor.** Replacing the whole database with an older, correctly signed copy of itself passes the checks of section 7 alone. The local anchor (section 7.1) catches this; an attacker who can also rewrite the anchor file is the next item.
- **An attacker with the signing key.** On the same machine, as the same OS user, such an attacker can rewrite the whole ledger and re-sign it. Exporting checkpoints off the machine (and later, optional on-chain anchoring) is what defends against this.
- **Behaviour.** The ledger proves that history was not edited. It does not prove that the agent behaved well, or that every action went through the gate.

## 2. Primitives

- **Hash:** SHA-256. `H(x)` is the 32-byte digest.
- **Signature:** Ed25519 (RFC 8032, pure, no prehash) via `node:crypto`.
- **Integers:** `u64be(n)` is the 8-byte big-endian encoding.
- **Hex:** lowercase, no prefix.
- **base64url:** RFC 4648 §5, no padding.
- **`||`:** byte concatenation. String literals are ASCII bytes, and `0x00` is a single zero byte.

### 2.1 Canonical JSON (`tgjson`)

`tgjson(v)` is RFC 8785 (JSON Canonicalization Scheme), with the clarifications below. Output is UTF-8.

1. Object keys are sorted by UTF-16 code units, recursively. There is no insignificant whitespace.
2. Numbers are serialised as ECMAScript `Number.prototype.toString` does (JCS §3.2.2.3). `-0` is serialised as `0`. `NaN` and `±Infinity` MUST be rejected.
3. Strings are escaped as ECMAScript `JSON.stringify` does (ES2019 well-formed). A lone surrogate is written as a lowercase `\udxxx` escape, not rejected. This is the one deviation from RFC 8785; it exists so the ledger can record every string a tool sent.
4. An own property named `__proto__` is an ordinary key.

**Lossless numbers (ADR 0010).** Events are parsed losslessly. A number whose source text is not its shortest ECMAScript form (an integer above 2^53 − 1, `1.0`, `1e3`, a long decimal) reaches the ledger as a `JSON.rawJSON(source)` value. `tgjson` MUST serialise such a value as its source token, unchanged, instead of rule 2. The verifier MUST parse stored JSON the same way (lossless) before re-hashing. Every other number follows rule 2. As a result, `1.0` and `1` hash differently: the ledger records what was sent, not a normalised value. The policy engine still treats unsafe integers in amount arguments as an error (fail closed). Money amounts SHOULD be sent as decimal strings.

## 3. Ledger identity and keys

Each ledger has:

- `ledgerId`: a random UUID v4. `ledgerIdBytes` is its 16 raw bytes, in RFC 9562 byte order.
- One Ed25519 key pair. `publicKey` is the 32 raw bytes. `keyId = hex(H(publicKey))[0..32]` (the first 16 bytes, as 32 hex chars).

v1 uses one key per ledger; key rotation is not part of `tg-ledger/1`. The private key is stored in a file with mode `0600`, outside the database: `<configDir>/ledger-signing-key.pem` (PKCS#8 PEM), next to `hmac-secret.key` (ADR 0014). Moving them to the OS keychain is deferred (see `backlog.md`).

## 4. Entries

Entry `seq` (starting at **1**, contiguous, with no gaps) stores one event (see `event-schema.md`). Redaction has already been applied to the event, and the event records the rule version and the redacted paths.

```
prevHash(1)      = 32 zero bytes
prevHash(n)      = entryHash(n-1)
entryHash(n)     = H( "tg-ledger/1 entry" || 0x00 || ledgerIdBytes || u64be(n) || prevHash(n) || tgjson(event_n) )
```

Ordering comes from `seq`. The event's `ts` field is informational and MUST NOT be used for ordering.

## 5. Checkpoints

A checkpoint signs a contiguous block of entries `(fromSeq .. toSeq)`, both inclusive. `fromSeq` is the previous checkpoint's `toSeq + 1`, or `1` for the first checkpoint. A writer MUST create a checkpoint when `everyEntries` entries are pending, when `everySeconds` have passed with entries pending, and on clean shutdown.

### 5.1 Merkle root

`merkleRoot = MTH(entryHash(fromSeq), ..., entryHash(toSeq))` using RFC 6962 §2.1:

```
MTH({})        = H("")                         (not used: blocks are never empty)
MTH({d0})      = H(0x00 || d0)
MTH(D[n])      = H(0x01 || MTH(D[0:k]) || MTH(D[k:n]))   where k = largest power of two < n
```

Inclusion proofs (`ledger proof <seq>`) are RFC 6962 §2.1.1 audit paths against the checkpoint that covers `seq`.

### 5.2 Body and signature

```json
{
  "spec": "tg-ledger/1",
  "ledgerId": "<uuid>",
  "checkpointSeq": 1,
  "fromSeq": 1,
  "toSeq": 256,
  "merkleRoot": "<hex>",
  "lastEntryHash": "<hex of entryHash(toSeq)>",
  "prevCheckpointHash": "<hex; 64 zeros for checkpointSeq 1>",
  "createdAt": "2026-10-29T07:00:00.000Z",
  "keyId": "<32 hex chars>"
}
```

```
checkpointMessage = "tg-ledger/1 checkpoint" || 0x00 || tgjson(body)
signature         = Ed25519.sign(privateKey, checkpointMessage)        (64 bytes)
checkpointHash    = H(checkpointMessage)
```

`prevCheckpointHash` of checkpoint `k` is the `checkpointHash` of checkpoint `k-1`. `checkpointSeq` starts at 1 and is contiguous.

## 6. Export format (JSON Lines)

`ledger export` writes UTF-8 JSON Lines. Each line is a JSON object; the field order within a line does not matter.

1. The first line is the header: `{"kind":"header","spec":"tg-ledger/1","ledgerId":"…","publicKey":"<base64url 32 bytes>","keyId":"…"}`
2. An entry line: `{"kind":"entry","seq":n,"prevHash":"<hex>","hash":"<hex>","event":{…}}`
3. A checkpoint line: `{"kind":"checkpoint","body":{…},"signature":"<base64url 64 bytes>"}`. It appears directly after the entry line for its `toSeq`.

Entries appear in increasing `seq`. Entries after the last checkpoint MAY be present. They are reported as "unsigned tail", not as an error.

## 7. Verification algorithm

Input: an export (or the database). Output: `ok`, or the first failure with its kind and `seq` (or `checkpointSeq`).

1. Parse the header. If `spec` is `tg-ledger/<n>` with `n` above the newest format this verifier knows, stop with `NEWER_VERSION` (§7.2). Check `spec == "tg-ledger/1"` and `keyId == hex(H(publicKey))[0..32]`. If an expected public key or `keyId` was supplied out of band, it MUST match.
2. For each entry in order, with `expectedSeq` starting at 1:
   1. `seq == expectedSeq`, otherwise fail `SEQ_GAP` (deletion or reorder) or `SEQ_DUPLICATE` (insertion).
   2. If the event's `schemaVersion` is an integer above the newest event schema this verifier knows, the entry was written by a newer SudoWall: remember the first such `seq`, check only steps 3 and 4 over the stored text, and go on (§7.2). Otherwise the event parses against the event schema for its `schemaVersion`, or fail `BAD_EVENT`.
   3. `prevHash` equals the previous computed `entryHash` (zeros for seq 1), otherwise fail `CHAIN_BREAK`.
   4. Recompute `entryHash`. It must equal `hash`, otherwise fail `HASH_MISMATCH`.

   The stored event text MUST be the canonical form of its own lossless parse, otherwise fail `BAD_EVENT`. When verifying a database, the denormalised columns (`ts`, `event_id`, `type`, `raw_sha256`) MUST agree with the event, otherwise fail `COLUMN_MISMATCH`.

3. For each checkpoint in order:
   1. `checkpointSeq` is contiguous from 1. `fromSeq` is the previous `toSeq + 1`, or 1 for the first. `fromSeq ≤ toSeq`. `ledgerId` and `keyId` match the header. Otherwise fail `CHECKPOINT_SEQUENCE`.
   2. The Ed25519 signature verifies over `checkpointMessage`, otherwise fail `BAD_SIGNATURE`.
   3. `prevCheckpointHash` matches, otherwise fail `CHECKPOINT_CHAIN_BREAK`.
   4. If `toSeq` is beyond the last entry, fail `TRUNCATED` (signed entries were removed).
   5. `lastEntryHash == entryHash(toSeq)` and `merkleRoot` matches the recomputed root, otherwise fail `CHECKPOINT_MISMATCH`, reporting the block's `fromSeq` (a consistent rewrite cannot be pinpointed further from a Merkle root).
4. If an expected checkpoint (the anchor, section 7.1) was supplied: the ledger id MUST match it, a checkpoint with its `checkpointSeq` MUST exist and its hash MUST equal the anchored hash, otherwise fail `ROLLBACK`.
5. Report `ok` with `lastSignedSeq`, `unsignedTail = lastSeq - lastSignedSeq`, `latestCheckpointHash`, `anchored` (an expected checkpoint was checked) and `unsigned` (entries exist and no checkpoint does).

Verifying a database reads it in one transaction, so a gateway appending at the same time cannot make entries and checkpoints disagree.

### 7.1 Local anchor and rollback

Each time the ledger signs a checkpoint it also writes `ledger-anchor.json` in the key directory (`sudowall/ledger-anchor@1`: `ledgerId`, `keyId`, `checkpointSeq`, `toSeq`, `checkpointHash`, `createdAt`; mode 0600, written to a temporary file and renamed). The anchor only moves forward: a write with a lower `checkpointSeq` is ignored. `sudowall ledger verify` checks against it by default, and `--expect-checkpoint <seq>:<hash>` (or an anchor JSON) checks against one kept elsewhere. A database older than its anchor, or from another ledger, fails `ROLLBACK`; an anchor that exists but cannot be read is also reported as `ROLLBACK`, never as verified.

`sudowall ledger verify` warns when no entry is signed yet and notes when no anchor was found. `--strict` fails when any entry is newer than the last signed checkpoint, or no anchor was found; run it after the gateways stopped (they sign pending entries on a clean shutdown). `sudowall ledger anchor` prints the current anchor so it can be copied off the machine. The anchor lives next to the signing key, so it does not stop an attacker who controls that directory; a copy kept elsewhere does.

### 7.2 Data from a newer SudoWall

A failure kind says what went wrong; `NEWER_VERSION` says this verifier cannot tell. It is reported when the header or a checkpoint uses a newer `tg-ledger/<n>`, or when an entry's event has a newer `schemaVersion` and nothing this verifier can check failed (the hash chain over the stored text, the signatures, the anchor). Any check that fails first is reported instead, so relabelling an edited entry as "newer" still breaks the chain or a signed checkpoint. `NEWER_VERSION` is not tampering and not `ok`: the CLI prints `CANNOT VERIFY: entry <seq> was written by a newer SudoWall (v<version>; event schema <n>, this build reads up to <m>), upgrade to verify it.` and exits `5`, never the tamper exit code `4`.

**Downgrades are not supported; upgrading is.** A newer build reads and verifies everything an older one wrote, including ledgers that mix both (event schema 1 entries followed by 2). An older build that meets newer data stops with `NEWER_VERSION` and exit code `5` and changes nothing: it never reports the data as damaged, never migrates it down and never appends to it. Builds before 0.7.1 do not know `NEWER_VERSION` and report newer events as `BAD_EVENT` (exit 4); use 0.7.1 or later to look at newer data, or better, upgrade.

State database tables are versioned per component in `tg_schema`. A build that finds a component newer than it supports refuses the database with the same kind of message (`upgrade to open it`) and exit code `5`; `wrap` and `serve` check before they start. Builds from 0.8.0 on record their version in `tg_writer` so older builds can name it; the version is shown only when it is a plain `x.y.z` string.

## 8. Redaction

Redaction runs **before** the event is hashed, so the chain commits to the redacted form, and redacted secrets never enter the database. Each rule (see `ConfigSchema.redaction`) selects a JSON Pointer in arguments and/or result:

- `removed`: the value is replaced by the string `"[redacted]"`.
- `hmac-sha256`: the value is replaced by `"hmac-sha256:" || hex(HMAC-SHA256(redactionKey, tgjson(value)))`. This lets an investigator test whether two redacted values were equal, without exposing them, and resists brute-forcing low-entropy secrets. `redactionKey` is 32 random bytes per ledger, stored next to the signing key with mode `0600`.

The event records `redaction.ruleVersion` and every `{path, method}` applied. Changing the rules means incrementing `ruleVersion`. The recorded value is `1000 × built-in version + user ruleVersion` (ADR 0014).

**Built-in rules (version 2)**, applied after the configured rules, to `tool.call` arguments and to `tool.result` results and error messages:

- **Secret keys.** The value of any object key that, lowercased with `-`, `_`, `.` and spaces removed, ends in `password`, `passwd`, `passphrase`, `secret`, `apikey`, `privatekey`, `secretkey`, `signingkey`, `mnemonic`, `seedphrase`, `authorization`, `cookie`, `credential(s)` or `{access,refresh,auth,bearer,id,session,api,oauth,csrf,xsrf}token` is replaced by its `hmac-sha256` tag. The bare key `token` is not redacted (payment tools use it for a currency).
- **Secret values.** In every string, these substrings are replaced by `[redacted]` (method `removed`), using `findSecrets` from `@sudowall/core` at its aggressive level: PEM private key blocks, JWTs, GitHub tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`), `sk-` API keys, Slack `xox?-` tokens, AWS access key ids and 40-character AWS secret access keys, Google `AIza` keys, Stripe `sk_/rk_` keys, `Bearer <token>`, the value of an UPPER_CASE assignment ending in PASSWORD, SECRET, TOKEN or KEY (`DB_PASSWORD=...`), and the value of a `password:`, `secret=`, `api_key:`, `client_secret=`-style assignment in any case (`password: hunter2` is stored as `password: [redacted]`). Version 1 (0.9.0 and earlier) did not cover the last three.
- **Known gaps.** A bare 64-hex private key or a seed phrase in free text, without a secret-looking key, is not recognised. Use a configured rule for tools that return such values.

**Storage limit.** After redaction, `tool.result.resultSha256` is the hash of `tgjson(result)`. If that text is longer than `ledger.maxStoredResultBytes`, `result` is stored as `null` and `truncated` is `true`.

## 9. Storage (informative)

SQLite in WAL mode, `synchronous = NORMAL` by default or `FULL` with `ledger.durability: "power-loss"` (ADR 0014). Tables: `ledger_meta(spec, ledger_id, public_key, key_id, created_at)`, `ledger_entries(seq PRIMARY KEY, ts, event_id UNIQUE, type, raw_sha256, event_json, prev_hash, hash)`, `ledger_checkpoints(checkpoint_seq PRIMARY KEY, from_seq, to_seq, body_json, signature, hash)`. `ts`, `event_id`, `type` and `raw_sha256` are copies of event fields for lookups; verification checks them. Triggers refuse UPDATE and DELETE. Policy state (`first_seen`, budgets) is stored as `policy.state` entries and read through partial expression indexes on `ledger_entries` (`json_extract` of the policy name, sink, argument, value hash and `ts`); the `policy_first_seen` and `policy_spend` tables of 0.9.0 are imported once and then ignored, and `sudowall ledger verify` warns if rows appear in them later. Appends from several processes are serialised by an IMMEDIATE transaction. The export format, not the table layout, is the interoperability contract.
