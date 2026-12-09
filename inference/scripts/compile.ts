import * as Command from "@effect/platform/Command"
import * as CommandExecutor from "@effect/platform/CommandExecutor"
import * as FileSystem from "@effect/platform/FileSystem"
import * as Path from "@effect/platform/Path"
import { BunContext } from "@effect/platform-bun"
import { IcnBinaryIdentity } from "@magnitudedev/icn-protocol"
import { ICN_EXECUTABLE_NAME } from "@magnitudedev/release/executables"
import { releaseBuildEnvironment, type ReleaseHost } from "@magnitudedev/release/targets"
import { Effect, Option, Schema, Stream } from "effect"
import { createHash } from "node:crypto"
import { delimiter, dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { stageNvrtc } from "../../packages/release/scripts/build/nvrtc"
import { collectWindowsRuntime } from "../../packages/release/scripts/build/windows-runtime"

export const INFERENCE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const NVRTC_CACHE = resolve(INFERENCE_ROOT, "target/nvrtc")

/**
 * `release` is the clean, locked, baseline-CPU build of the host's release target;
 * `development` is an incremental debug build for this machine sharing the workspace target directory.
 */
export type InferenceBuildProfile = "release" | "development"

export interface BuildInferenceInput {
  readonly host: ReleaseHost
  readonly profile: InferenceBuildProfile
  /** Print successful compiler diagnostics, or retain them only for a failed build. */
  readonly diagnostics: "all" | "errors"
  /**
   * The identity of a target this build host cannot execute, as read from a probe of the same
   * source. A cross build supplies it; a native build reads it from the binary it just linked.
   */
  readonly identity?: IcnBinaryIdentity
}

/** The service binary and the files of its installation's `runtime/` directory. */
export interface InferenceBuild {
  readonly binary: string
  readonly identity: IcnBinaryIdentity
  /** NVRTC on CUDA hosts; the MSVC CRT closure on Windows. */
  readonly runtimeLibraries: readonly string[]
  /** License notices of redistributed runtime libraries (NVRTC). */
  readonly runtimeNotices: readonly string[]
}

export class InferenceBuildFailed extends Schema.TaggedError<InferenceBuildFailed>()("InferenceBuildFailed", {
  message: Schema.String,
}) {}

const CargoMessage = Schema.Struct({
  reason: Schema.String,
  executable: Schema.optionalWith(Schema.NullOr(Schema.String), { as: "Option", exact: true }),
  target: Schema.optionalWith(Schema.Struct({ name: Schema.String }), { as: "Option", exact: true }),
  message: Schema.optionalWith(
    Schema.Struct({ rendered: Schema.optionalWith(Schema.NullOr(Schema.String), { as: "Option", exact: true }) }),
    { as: "Option", exact: true },
  ),
})
type CargoMessage = typeof CargoMessage.Type
const decodeCargoMessage = Schema.decodeUnknown(Schema.parseJson(CargoMessage))

const renderedDiagnostic = (message: CargoMessage): Option.Option<string> =>
  message.reason === "compiler-message"
    ? message.message.pipe(Option.flatMap((value) => value.rendered), Option.flatMap(Option.fromNullable))
    : Option.none()

/** The executables Cargo reports for `name`. */
export const cargoExecutables = (messages: readonly CargoMessage[], name: string): readonly string[] =>
  messages.flatMap((message) =>
    message.reason === "compiler-artifact" && Option.exists(message.target, (target) => target.name === name)
      ? message.executable.pipe(Option.flatMap(Option.fromNullable), Option.toArray)
      : [])

/** Decodes Cargo's JSON message stream, forwarding rendered diagnostics as they arrive. */
export const readCargoMessages = (
  lines: Stream.Stream<string, InferenceBuildFailed>,
  writeDiagnostic: (rendered: string) => Effect.Effect<void>,
): Effect.Effect<{ readonly messages: readonly CargoMessage[]; readonly diagnostics: readonly string[] }, InferenceBuildFailed> =>
  lines.pipe(
    Stream.filter((line) => line.trim().length > 0),
    Stream.mapEffect((line) => decodeCargoMessage(line).pipe(
      Effect.mapError(() => new InferenceBuildFailed({ message: `Cargo emitted a malformed message: ${line.slice(0, 200)}` })),
    )),
    Stream.tap((message) => Option.match(renderedDiagnostic(message), { onNone: () => Effect.void, onSome: writeDiagnostic })),
    Stream.runCollect,
    Effect.map((chunk) => {
      const messages = [...chunk]
      return { messages, diagnostics: messages.flatMap((message) => Option.toArray(renderedDiagnostic(message))) }
    }),
  )

const writeStderr = (text: string) => Effect.sync(() => { process.stderr.write(text) })

const runCargoBuild = (
  arguments_: readonly string[],
  /** Added to the inherited environment. */
  environment: Readonly<Record<string, string>>,
  diagnostics: BuildInferenceInput["diagnostics"],
): Effect.Effect<readonly CargoMessage[], InferenceBuildFailed, CommandExecutor.CommandExecutor> =>
  Effect.scoped(Effect.gen(function* () {
    const child = yield* Command.make("cargo", ...arguments_).pipe(
      Command.workingDirectory(INFERENCE_ROOT),
      Command.env(environment),
      Command.start,
    )
    const [cargo, stderr, exitCode] = yield* Effect.all([
      readCargoMessages(
        child.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.mapError(() => new InferenceBuildFailed({ message: "Cargo output failed" }))),
        (rendered) => diagnostics === "all" ? writeStderr(rendered) : Effect.void,
      ),
      child.stderr.pipe(
        Stream.decodeText(),
        Stream.tap((text) => diagnostics === "all" ? writeStderr(text) : Effect.void),
        Stream.runFold("", (all, text) => all + text),
      ),
      child.exitCode,
    ], { concurrency: "unbounded" })
    if (exitCode !== 0) {
      return yield* new InferenceBuildFailed({
        message: `cargo build failed with exit ${exitCode}:\n${[stderr, ...cargo.diagnostics].join("\n").trim().slice(-8_000)}`,
      })
    }
    return cargo.messages
  })).pipe(Effect.mapError((cause) =>
    cause instanceof InferenceBuildFailed ? cause : new InferenceBuildFailed({ message: `cargo build failed: ${String(cause)}` })))

const readIdentity = (binary: string) =>
  Command.make(binary, "version", "--json").pipe(
    Command.env({ LD_LIBRARY_PATH: "", DYLD_LIBRARY_PATH: "" }),
    Command.string,
    Effect.flatMap(Schema.decodeUnknown(Schema.parseJson(IcnBinaryIdentity))),
    Effect.mapError((cause) => new InferenceBuildFailed({ message: `the identity probe of ${binary} failed: ${String(cause)}` })),
  )

/**
 * The engine build identity a cross build embeds. `EngineBuild::current()` hashes the compile-time
 * Rust closure identity — which folds in the target triple — with the checked kernel bundle
 * identity. A build host that cannot run the target's executable reads both from that target's own
 * build directory instead, so the stamped identity is the one the executable computes.
 */
const crossNativeBuild = (
  buildDirectory: string,
): Effect.Effect<string, InferenceBuildFailed, FileSystem.FileSystem> => Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const entries = yield* fs.readDirectory(buildDirectory).pipe(
    Effect.mapError((cause) => new InferenceBuildFailed({
      message: `the target's build directory ${buildDirectory} is unreadable: ${String(cause)}`,
    })),
  )
  const variable = "cargo:rustc-env=MAGNITUDE_ENGINE_RUST_BUILD="
  const rustBuilds = new Set<string>()
  const kernelIdentities = new Set<string>()
  for (const entry of entries) {
    if (entry.startsWith("magnitude-engine-")) {
      const output = yield* fs.readFileString(resolve(buildDirectory, entry, "output")).pipe(Effect.orElseSucceed(() => ""))
      for (const line of output.split("\n")) {
        if (line.startsWith(variable)) rustBuilds.add(line.slice(variable.length).trim())
      }
    }
    if (entry.startsWith("magnitude-kernels-bundle-")) {
      const generated = yield* fs.readFileString(resolve(buildDirectory, entry, "out", "kernels.rs")).pipe(Effect.orElseSucceed(() => ""))
      const identity = /pub fn identity\(\) -> &'static str \{ "([0-9a-f]+)" \}/.exec(generated)?.[1]
      if (identity !== undefined) kernelIdentities.add(identity)
    }
  }
  if (rustBuilds.size !== 1) {
    return yield* new InferenceBuildFailed({ message: `the target's build reported ${rustBuilds.size} engine build identities` })
  }
  if (kernelIdentities.size !== 1) {
    return yield* new InferenceBuildFailed({ message: `the target's build reported ${kernelIdentities.size} kernel bundle identities` })
  }
  const rustBuild = [...rustBuilds][0]!
  const version = rustBuild.split("+")[0]!
  const digest = createHash("sha256")
    .update(rustBuild)
    .update(Buffer.from([0]))
    .update([...kernelIdentities][0]!)
    .digest("hex")
  return `${version}+src.${digest.slice(0, 24)}`
})

const windowsRuntime = (files: readonly string[], host: ReleaseHost) => Effect.gen(function* () {
  const redistributable = process.env.VCToolsRedistDir
  if (!redistributable) {
    return yield* new InferenceBuildFailed({ message: "Windows builds require the Visual Studio compiler environment (VCToolsRedistDir)" })
  }
  // Seismic loads nvcuda.dll and vulkan-1.dll at runtime; neither may be an import.
  return yield* collectWindowsRuntime({
    files,
    redistributable: resolve(redistributable, host.id.includes("arm64") ? "arm64" : "x64", "Microsoft.VC143.CRT"),
  }).pipe(Effect.mapError((cause) => new InferenceBuildFailed({ message: `Windows runtime closure failed: ${cause.message}` })))
})

const hasExecutableOnPath = (name: string) => Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  for (const directory of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    if (yield* fs.exists(resolve(directory, name))) return true
  }
  return false
})

export const buildInference = ({
  host,
  profile,
  diagnostics,
  identity: providedIdentity,
}: BuildInferenceInput): Effect.Effect<InferenceBuild, InferenceBuildFailed, CommandExecutor.CommandExecutor | FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const release = profile === "release"
    const targetDirectory = resolve(INFERENCE_ROOT, "target", `release-${host.id}`)
    if (release) {
      yield* fs.remove(targetDirectory, { recursive: true, force: true }).pipe(
        Effect.mapError((cause) => new InferenceBuildFailed({ message: `unable to clean ${targetDirectory}: ${String(cause)}` })),
      )
    }
    const isLinux = host.id.startsWith("linux-")
    const useLinuxLld = release && isLinux && (yield* hasExecutableOnPath("ld.lld").pipe(Effect.orElseSucceed(() => false)))
    const releaseRustflags: string[] = []
    if (isLinux) {
      // Drop DWARF sections from the final Linux ELF while keeping .symtab function names and .eh_frame unwinding.
      releaseRustflags.push("-C", "strip=debuginfo")
      if (useLinuxLld) {
        releaseRustflags.push("-C", "link-arg=-fuse-ld=lld")
      }
    }
    const messages = yield* runCargoBuild([
      "build",
      ...(release ? ["--release", "--locked", "--target", host.rustTarget] : []),
      "-p",
      "magnitude-service-server",
      "--bin",
      ICN_EXECUTABLE_NAME,
      "--message-format",
      "json-render-diagnostics",
    ], release
      ? {
        ...releaseBuildEnvironment(host),
        CARGO_TARGET_DIR: targetDirectory,
        // Override ambient configuration so it cannot raise the CPU baseline (no `target-cpu`).
        // The server's build script owns the Linux `../runtime` rpath; on Linux we strip DWARF and select lld when available.
        CARGO_ENCODED_RUSTFLAGS: releaseRustflags.join("\x1f"),
      }
      : {}, diagnostics)
    const executables = cargoExecutables(messages, ICN_EXECUTABLE_NAME)
    if (executables.length !== 1) {
      return yield* new InferenceBuildFailed({ message: `Cargo reported ${executables.length} ${ICN_EXECUTABLE_NAME} executables` })
    }
    const binary = executables[0]!
    // A cross build stamps what its own executable would report: the probe supplies the fields
    // only a running binary knows, and the engine build identity is re-derived from this target's
    // build outputs because it folds in the target triple.
    const identity = providedIdentity === undefined
      ? yield* readIdentity(binary)
      : {
        ...providedIdentity,
        native_build: yield* crossNativeBuild(resolve(targetDirectory, host.rustTarget, "release", "build")),
      }
    const nvrtc = yield* Option.match(host.nvrtc, {
      onNone: () => Effect.succeed({ libraries: [], notices: [] }),
      onSome: (redistributable) => stageNvrtc(redistributable, NVRTC_CACHE).pipe(
        Effect.map((staged) => ({ libraries: staged.libraries, notices: [staged.license] })),
        Effect.mapError((cause) => new InferenceBuildFailed({ message: cause.message })),
      ),
    })
    const crt = host.id.startsWith("windows-")
      ? yield* windowsRuntime([binary, ...nvrtc.libraries], host)
      : []
    return { binary, identity, runtimeLibraries: [...nvrtc.libraries, ...crt], runtimeNotices: nvrtc.notices }
  })

/** Promise entry point for the release build scripts. */
export const buildInferenceBinary = (input: BuildInferenceInput): Promise<InferenceBuild> =>
  Effect.runPromise(buildInference(input).pipe(Effect.provide(BunContext.layer)))
