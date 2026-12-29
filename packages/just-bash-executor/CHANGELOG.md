# @just-bash/executor

## 7.0.5

### Patch Changes

- [#822](https://github.com/vercel-labs/just-bash/pull/822) [`be41998`](https://github.com/vercel-labs/just-bash/commit/be419986aa0dad50d50ff8053dc67510e9c16c02) Thanks [@privatenumber](https://github.com/privatenumber)! - Reject JSON flag values and piped JSON objects that exceed the nesting depth or element limit before calling the tool.

- [#812](https://github.com/vercel-labs/just-bash/pull/812) [`0841633`](https://github.com/vercel-labs/just-bash/commit/0841633914f508a2da411b4c440a6c7536ab6e36) Thanks [@cramforce](https://github.com/cramforce)! - Add deterministic structured fuzz suites, static architectural guards, and broad hardening across the runtime, filesystem, network, parser/interpreter, commands, and worker bridges:

  - **Defense-in-depth & worker isolation**: Unify shared defense tables across `DefenseInDepthBox`, `WorkerDefenseInDepth`, `python3`, and `sqlite3` workers; add a fail-closed strict-mode violation latch and abort/host-root stderr scrubbing at the command dispatch boundary; harden dynamic `import()` scheme/query/path normalization, function-target `Object`/`Reflect` descriptor guards, `Object.prototype.__proto__` setter, `Error.prepareStackTrace`, `Module.*`, `process.*`, `AbortSignal.timeout`, `Buffer.allocUnsafe`/`poolSize`, `undici.globalDispatcher`, legacy static `RegExp` properties, and exotic built-in prototypes; route all worker threads through `createIsolatedWorker()` with stripped `{ TZ }` env and lazy `undici` cleanup; add automated main-thread + worker global/process surface canary tests.
  - **Filesystem & archive sandboxing**: Centralize `writeFileReplacingSymlink` with a single-lock atomic fast path on `ReadWriteFs`/`MountableFs` across `tar`, `gzip`, `sed`, `yq`, `xan`, and `sort -o`; implement `MountableFs.readdirWithFileTypes()`; harden `OverlayFs` FIFO reads, symlink depth limits, and case/Unicode NFC-NFD whiteouts; enforce trailing-slash `EISDIR`, symlink-policy `mv`/`cp`/`rm`/`ln`/`chmod -R`, RFC 8878 `zstd` pre-decompression frame size checks, and `sanitizeFsError` fatal-error preservation.
  - **Network & `curl`**: Restrict allow-list matching to `http:`/`https:` non-opaque origins with NFKC/control-char path checks and RFC 7230 method validation; fix IPv6 `::` + IPv4-tail parsing and special-purpose IP/hostname ranges; bound cumulative redirect/response headers and duplicate `Content-Length`; harden `curl` header parsing, multipart boundary/escaping, and single-pass `-w` formatting.
  - **Parser, interpreter, regex, & commands**: Fix arithmetic parser/evaluator recursion, OOM, DAG expansion, and nested `((...))` handling; isolate subshell/pipeline/substitution state; enforce readonly/nameref, array, FD, and `catch`/`.catch` fatal-error propagation across `src/` (backed by codebase-wide AST hygiene tests); add construction-time DAG node budgets and `lint:banned` rules in `query-engine`/`yq`; fix `UserRegex`/`ConstantRegex` zero-length surrogate handling and `matchGlob` bracket/cache bugs; bound eager output in `rg`, `fold`, `comm`, `rev`, `unexpand`, `uniq`, and `sqlite3` formatters; harden `transform/serialize.ts`, `Sandbox`, CLI option parsing, `js-exec` polyfills/ESM resolution, `worker-bridge` SAB bounds/UTF-8 limits/shutdown, and `@just-bash/executor` argument handling.
  - **Structured fuzzing scripts**: Add `pnpm test:fuzz:structured` (19 deterministic unit fuzz suites with `FUZZ_SEED` / `FUZZ_SCALE`) and `pnpm test:fuzz:structured:deep`, plus 3 WASM fuzz suites.

- Updated dependencies [[`d4b8733`](https://github.com/vercel-labs/just-bash/commit/d4b87333903fe8a62cac62bc53867160b69402ed), [`0841633`](https://github.com/vercel-labs/just-bash/commit/0841633914f508a2da411b4c440a6c7536ab6e36)]:
  - just-bash@3.6.5

## 7.0.4

### Patch Changes

- Updated dependencies [[`14a53c4`](https://github.com/vercel-labs/just-bash/commit/14a53c45f868cf3df1d339c9166eb8fd959e1f93)]:
  - just-bash@3.6.4

## 7.0.3

### Patch Changes

- Updated dependencies [[`140aad6`](https://github.com/vercel-labs/just-bash/commit/140aad6b17ccc6b4b7815691ea4e46cb1eb5ecbc)]:
  - just-bash@3.6.3

## 7.0.2

### Patch Changes

- Updated dependencies [[`ec5ab76`](https://github.com/vercel-labs/just-bash/commit/ec5ab766551d479f2782b078b373d49ddc78bd26)]:
  - just-bash@3.6.2

## 7.0.1

### Patch Changes

- Updated dependencies [[`8386d25`](https://github.com/vercel-labs/just-bash/commit/8386d253f257ca8c2696075e44d0caedc44270aa), [`3ebd1c2`](https://github.com/vercel-labs/just-bash/commit/3ebd1c291462bc6bad3c6df7ebfe563d8799bfd9), [`8fc1930`](https://github.com/vercel-labs/just-bash/commit/8fc1930c50c198c4b6ea9d29c29ae1864ae38de3), [`7c39159`](https://github.com/vercel-labs/just-bash/commit/7c391598ec1efc4ffcc12388546fbef8f76a7b4e), [`58d1ecf`](https://github.com/vercel-labs/just-bash/commit/58d1ecf31b768ea9834e151b166cf4cea32046ba), [`ad9039a`](https://github.com/vercel-labs/just-bash/commit/ad9039a850d71ddd67d7786550b9f32ed8f12dc0), [`f0baa00`](https://github.com/vercel-labs/just-bash/commit/f0baa001a3dfb69e1daed52c612400153a1ea2d8), [`864dfe5`](https://github.com/vercel-labs/just-bash/commit/864dfe5d4b9cf0447c4eb2002193f2ab2008bd0e), [`6df20ce`](https://github.com/vercel-labs/just-bash/commit/6df20cebf56bf9bcc2d63b425f26a7446b13a67d), [`9ab0e0d`](https://github.com/vercel-labs/just-bash/commit/9ab0e0d34c1d24978cd40ae890a91ccb223cc606)]:
  - just-bash@3.6.1

## 7.0.0

### Patch Changes

- Updated dependencies [[`7313062`](https://github.com/vercel-labs/just-bash/commit/7313062a04dc9c04a7a7c4bc2f1e2f2b8d9097f0), [`52a5617`](https://github.com/vercel-labs/just-bash/commit/52a5617043074e1e62e2158f211c61a4e901431c), [`a36c324`](https://github.com/vercel-labs/just-bash/commit/a36c3248d001e227378879c94a31b9fb54e6bd11), [`31ac823`](https://github.com/vercel-labs/just-bash/commit/31ac823989ae8decc1bc534eee5caaede6d5fef3), [`e0cca16`](https://github.com/vercel-labs/just-bash/commit/e0cca16192e8ab62754b4272b7338467cc05ea92), [`017a911`](https://github.com/vercel-labs/just-bash/commit/017a911d3b687d44bb0e2de707b78f02ec825569), [`c21d678`](https://github.com/vercel-labs/just-bash/commit/c21d678ea07350bf8d535d352922f71303f4ca06), [`4af0dc0`](https://github.com/vercel-labs/just-bash/commit/4af0dc0ff06b2985f19f692067af115b4ab4669d), [`632090a`](https://github.com/vercel-labs/just-bash/commit/632090a60b710608e2180638a757172dc0316b2c), [`128feaa`](https://github.com/vercel-labs/just-bash/commit/128feaae87b438d7484d55bd22abbd4d106a4aa0), [`90df057`](https://github.com/vercel-labs/just-bash/commit/90df0572d3a60a459ec1bd0d13035a17c53ca63f), [`130da94`](https://github.com/vercel-labs/just-bash/commit/130da942f0ebd948bd957c1208ec8908503281b7), [`0353b22`](https://github.com/vercel-labs/just-bash/commit/0353b22ca56ae88f06a5c4e9c784ca9b075051b2), [`ef8c75d`](https://github.com/vercel-labs/just-bash/commit/ef8c75deaeb74fc314767512d1550bcc84407d4e), [`cc35fab`](https://github.com/vercel-labs/just-bash/commit/cc35fab4ffdd7498dd45ab6d2247a95b5db551ee), [`4ee035b`](https://github.com/vercel-labs/just-bash/commit/4ee035b6770bb0d6fd7998f22ea6651544433cf9), [`5d19cc3`](https://github.com/vercel-labs/just-bash/commit/5d19cc373e691f389a2e5c1ba24766b14fb08bad)]:
  - just-bash@3.6.0

## 6.0.0

### Patch Changes

- [#394](https://github.com/vercel-labs/just-bash/pull/394) [`556a739`](https://github.com/vercel-labs/just-bash/commit/556a7397563f3db5b000329d58bc66fa0074ce77) Thanks [@cramforce](https://github.com/cramforce)! - Replace the custom js-exec QuickJS worker with run, using synchronous host bindings and native module loading while preserving filesystem, tools, process, fetch, output-limit, and cancellation behavior. Keep queue admission inside the JavaScript deadline, restore argv-only `spawnSync` execution, top-level-await module detection, optional tool exposure, and the historical 8 MiB per-call bridge ceiling. Make the aggregate bridge request ceiling configurable, bound filesystem and module reads before allocation, preserve module-loader and bootstrap diagnostics, and enforce source, generated guest configuration, and combined-output byte limits without allowing `process.exit()` to clear limit failures. Preserve binary `Buffer` filesystem writes and the `ArrayBuffer` filesystem contract, project command results before they cross into the guest, gate bootstrap-only host behavior to the bootstrap phase, parse guest stacks with bounded linear work, redact runtime stack paths, and forward cancellation through the companion executor into inline tool contexts and SDK Effect execution.

- Updated dependencies [[`f559fc1`](https://github.com/vercel-labs/just-bash/commit/f559fc1baadc6626fb88cb0446ac7740babb0d59), [`de3c2f3`](https://github.com/vercel-labs/just-bash/commit/de3c2f368ee1c11bab4d7250aaf43306e052a008), [`a2a5843`](https://github.com/vercel-labs/just-bash/commit/a2a5843e4b3526148c7bab04dcd7be8e859e713a), [`2d9d41f`](https://github.com/vercel-labs/just-bash/commit/2d9d41fd90ad024cf54a7bc0caa345af7966c410), [`bbf3881`](https://github.com/vercel-labs/just-bash/commit/bbf38812f621081f9c3203b7f887d1e5cb12dcaa), [`63cd013`](https://github.com/vercel-labs/just-bash/commit/63cd01319691db61d4f239335c58940257c1f864), [`062ce00`](https://github.com/vercel-labs/just-bash/commit/062ce005c0a7676163852fb6f0c8590cbdaa1d45), [`43c37ce`](https://github.com/vercel-labs/just-bash/commit/43c37cea24cea8e2f9ed9eab38906f85836f3502), [`4de3cd6`](https://github.com/vercel-labs/just-bash/commit/4de3cd6e167bb54cf239aae92c45ac15cc9e2117), [`b7f556f`](https://github.com/vercel-labs/just-bash/commit/b7f556fcbedc21ee4e346ad858f29c4d7d35a49e), [`4de3cd6`](https://github.com/vercel-labs/just-bash/commit/4de3cd6e167bb54cf239aae92c45ac15cc9e2117), [`4de3cd6`](https://github.com/vercel-labs/just-bash/commit/4de3cd6e167bb54cf239aae92c45ac15cc9e2117), [`4de3cd6`](https://github.com/vercel-labs/just-bash/commit/4de3cd6e167bb54cf239aae92c45ac15cc9e2117), [`4de3cd6`](https://github.com/vercel-labs/just-bash/commit/4de3cd6e167bb54cf239aae92c45ac15cc9e2117), [`022e260`](https://github.com/vercel-labs/just-bash/commit/022e260ec9bcdadd517704a3b96ffb5d948abd99), [`108c5cc`](https://github.com/vercel-labs/just-bash/commit/108c5ccf028e82bdcaabb2a5fd6b2640e56168f5), [`556a739`](https://github.com/vercel-labs/just-bash/commit/556a7397563f3db5b000329d58bc66fa0074ce77)]:
  - just-bash@3.5.0

## 5.0.2

### Patch Changes

- Updated dependencies [[`d40a42d`](https://github.com/vercel-labs/just-bash/commit/d40a42d514b22da4ed023635d747c8b3f029a6c5)]:
  - just-bash@3.4.2

## 5.0.1

### Patch Changes

- Updated dependencies [[`2c1831c`](https://github.com/vercel-labs/just-bash/commit/2c1831cc832d4b09ee4e1823526afb6ccca77942)]:
  - just-bash@3.4.1

## 5.0.0

### Patch Changes

- Updated dependencies [[`c5a2a4a`](https://github.com/vercel-labs/just-bash/commit/c5a2a4a35c7490276befa716acae3fe880c1fe89)]:
  - just-bash@3.4.0

## 4.0.0

### Patch Changes

- Updated dependencies [[`bd1df37`](https://github.com/vercel-labs/just-bash/commit/bd1df37f8ff836355f470e95dcaa004b769d1e61), [`abb904b`](https://github.com/vercel-labs/just-bash/commit/abb904b1e126d14aa437b05f006df83117f06db3), [`4f9bdec`](https://github.com/vercel-labs/just-bash/commit/4f9bdec02edb9eb72511546b759cb7e20bc2e27e), [`31d247f`](https://github.com/vercel-labs/just-bash/commit/31d247fe3a62f081b4462064da195552ab0a421c), [`d97425d`](https://github.com/vercel-labs/just-bash/commit/d97425dff8f51cfd773d22bc009561a09235cd1b), [`1a7940d`](https://github.com/vercel-labs/just-bash/commit/1a7940ddf91dec8f69125474a40cef1adebabee9), [`2208a34`](https://github.com/vercel-labs/just-bash/commit/2208a34e27d33a2fce712fbd024875ec60747553), [`47f604a`](https://github.com/vercel-labs/just-bash/commit/47f604a7f1e12730318e4c88c7872a5a35383056), [`d97425d`](https://github.com/vercel-labs/just-bash/commit/d97425dff8f51cfd773d22bc009561a09235cd1b), [`d97425d`](https://github.com/vercel-labs/just-bash/commit/d97425dff8f51cfd773d22bc009561a09235cd1b), [`6680247`](https://github.com/vercel-labs/just-bash/commit/66802470837cfac3a58a09e00d37b2070387ba7b), [`65dafd5`](https://github.com/vercel-labs/just-bash/commit/65dafd55afbfa7e62642ce485787f7d65fad4961), [`be55fec`](https://github.com/vercel-labs/just-bash/commit/be55fec4e23b3f5a42cf8eaeb6939b379f741ae1), [`3ee215c`](https://github.com/vercel-labs/just-bash/commit/3ee215c2ad56c96ce0d88e2813050df9f15afa38), [`19a02c2`](https://github.com/vercel-labs/just-bash/commit/19a02c297d110fde8a8a3376d6956c2c549d128e), [`1fbde34`](https://github.com/vercel-labs/just-bash/commit/1fbde341d74ff7f933d9cead9a390a6ab65b5df3), [`edc7f2f`](https://github.com/vercel-labs/just-bash/commit/edc7f2fac5337cebd19911c5756b76ed02e52090), [`eaedb5b`](https://github.com/vercel-labs/just-bash/commit/eaedb5bc34cffd2077b88bb1ccc48ea7e0545a48)]:
  - just-bash@3.3.0

## 3.0.0

### Patch Changes

- Updated dependencies [[`3d39a71`](https://github.com/vercel-labs/just-bash/commit/3d39a714b3751cedc173dffae27933dfe7b8b3b5), [`6df692f`](https://github.com/vercel-labs/just-bash/commit/6df692f236ca108c888552a67557998156ac845b), [`7c4caed`](https://github.com/vercel-labs/just-bash/commit/7c4caedf02599628f19b243f960d480760f5e476)]:
  - just-bash@3.2.0

## 2.0.0

### Patch Changes

- Updated dependencies [[`7a5a0b9`](https://github.com/vercel-labs/just-bash/commit/7a5a0b9ae3bf0524722653cbf4b45e6bc176cf22), [`af2e0f4`](https://github.com/vercel-labs/just-bash/commit/af2e0f4cdeb5417ea59e25140038c239dd8fd92d)]:
  - just-bash@3.1.0

## 1.0.4

### Patch Changes

- Updated dependencies [[`aec5643`](https://github.com/vercel-labs/just-bash/commit/aec56431d7d9b6fcb141bbfe25d26f4931f54f80), [`1ec5eec`](https://github.com/vercel-labs/just-bash/commit/1ec5eec0aefd099d23ac9f056df1e6612c81d49b), [`cb2b583`](https://github.com/vercel-labs/just-bash/commit/cb2b583b3f46e6bb4e6982c4bfe19903ec811a87)]:
  - just-bash@3.0.3

## 1.0.3

### Patch Changes

- Updated dependencies [[`150a915`](https://github.com/vercel-labs/just-bash/commit/150a915a1d45a2cc7f2b6aec3268f27116c34916), [`75d8dfd`](https://github.com/vercel-labs/just-bash/commit/75d8dfd3a322786250e3b0f81b1500c87610acb7), [`1369b77`](https://github.com/vercel-labs/just-bash/commit/1369b772fe887694c09ce834d1b0b21aa6420b59), [`4ece258`](https://github.com/vercel-labs/just-bash/commit/4ece2580d8cb707e6c6b7fa22897ea3fdd21739a), [`d64009a`](https://github.com/vercel-labs/just-bash/commit/d64009aef6bc1556e7c84b22ed455863275ea953), [`c9904de`](https://github.com/vercel-labs/just-bash/commit/c9904dea24ad2aa847749ee6289239c2a2c651fc)]:
  - just-bash@3.0.2

## 1.0.2

### Patch Changes

- Updated dependencies [[`01a4721`](https://github.com/vercel-labs/just-bash/commit/01a4721324350adea4b035b311f0b60ccdbb65ff)]:
  - just-bash@3.0.1

## 1.0.1

### Patch Changes

- [#235](https://github.com/vercel-labs/just-bash/pull/235) [`fd98df8`](https://github.com/vercel-labs/just-bash/commit/fd98df8048d658454ed0769c020594754bf6e43d) Thanks [@cramforce](https://github.com/cramforce)! - Upgrade to version that actually works beyond custom tools

## 1.0.0

### Minor Changes

- [#209](https://github.com/vercel-labs/just-bash/pull/209) [`b3bd85e`](https://github.com/vercel-labs/just-bash/commit/b3bd85ed816445e6d148290163a1900f49ebea82) Thanks [@cramforce](https://github.com/cramforce)! - Introducing plumbing for integrating executor and adding a peer package for the implememtation

### Patch Changes

- Updated dependencies [[`7cca738`](https://github.com/vercel-labs/just-bash/commit/7cca73831987e3331160f426b7a66d7217b8cf79), [`b3bd85e`](https://github.com/vercel-labs/just-bash/commit/b3bd85ed816445e6d148290163a1900f49ebea82), [`7cca738`](https://github.com/vercel-labs/just-bash/commit/7cca73831987e3331160f426b7a66d7217b8cf79)]:
  - just-bash@3.0.0
