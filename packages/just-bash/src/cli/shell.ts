/**
 * Interactive virtual shell CLI
 *
 * Usage:
 *   npx tsx src/cli/shell.ts [--cwd <dir>] [--files <json-file>]
 *
 * This provides an interactive shell experience using Bash's virtual filesystem.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { Bash } from "../Bash.js";
import { OverlayFs } from "../fs/overlay-fs/overlay-fs.js";
import { getErrorMessage } from "../interpreter/helpers/errors.js";

// ANSI colors
const colors = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  cyan: "\x1b[36m",
};

interface ShellOptions {
  cwd?: string;
  files?: Record<string, string>;
  env?: Record<string, string>;
  network?: boolean;
}

class VirtualShell {
  private env: Bash;
  private rl: readline.Interface;
  private running = true;
  private history: string[] = [];
  private readonly initialization: Promise<void>;

  private isInteractive: boolean;

  constructor(options: ShellOptions = {}) {
    // Use OverlayFs with current directory as root
    const root = process.cwd();
    const overlayFs = new OverlayFs({
      root,
      mountPoint: "/",
    });

    this.env = new Bash({
      fs: overlayFs,
      cwd: options.cwd || "/",
      env: {
        HOME: "/",
        USER: "user",
        SHELL: "/bin/bash",
        TERM: "xterm-256color",
        ...options.env,
      },
      // Network disabled by default; use --network to enable
      network:
        options.network === true
          ? { dangerouslyAllowFullInternetAccess: true }
          : undefined,
    });
    this.initialization = this.seedFiles(overlayFs, options.files);

    // Check if stdin is a TTY (interactive mode)
    this.isInteractive = process.stdin.isTTY === true;

    this.rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: this.isInteractive,
    });

    // Handle Ctrl+C
    this.rl.on("SIGINT", () => {
      process.stdout.write("^C\n");
      this.prompt();
    });

    // Handle close (only in interactive mode)
    if (process.stdin.isTTY) {
      this.rl.on("close", () => {
        this.running = false;
        console.log("\nGoodbye!");
        process.exit(0);
      });
    }
  }

  private async seedFiles(
    overlayFs: OverlayFs,
    files: Record<string, string> | undefined,
  ): Promise<void> {
    if (!files) return;
    for (const [fileName, content] of Object.entries(files)) {
      if (typeof content !== "string") {
        throw new TypeError(`Invalid --files content for ${fileName}`);
      }
      const virtualPath = overlayFs.resolvePath("/", fileName);
      await overlayFs.mkdir(path.posix.dirname(virtualPath), {
        recursive: true,
      });
      await overlayFs.writeFile(virtualPath, content);
    }
  }

  private syncHistory(): void {
    // Sync local history to Bash's BASH_HISTORY for the history command
    const envObj = this.env.getEnv();
    envObj.BASH_HISTORY = JSON.stringify(this.history);
  }

  private getPrompt(): string {
    const cwd = this.env.getCwd();
    const home = this.env.getEnv().HOME || "/home/user";

    // Replace home with ~
    let displayCwd = cwd;
    if (cwd === home) {
      displayCwd = "~";
    } else if (cwd.startsWith(`${home}/`)) {
      displayCwd = `~${cwd.slice(home.length)}`;
    }

    return `${colors.green}${colors.bold}user@virtual${colors.reset}:${colors.blue}${colors.bold}${displayCwd}${colors.reset}$ `;
  }

  private async executeCommand(command: string): Promise<void> {
    const trimmed = command.trim();

    // Skip empty commands
    if (!trimmed) {
      return;
    }

    // Add to history
    this.history.push(trimmed);

    // Handle shell built-ins that need special treatment
    if (trimmed === "exit" || trimmed.startsWith("exit ")) {
      const parts = trimmed.split(/\s+/);
      let exitCode = 0;
      if (parts[1] !== undefined) {
        const parsed = Number.parseInt(parts[1], 10);
        exitCode = Number.isNaN(parsed) ? 2 : parsed & 0xff;
      }
      console.log("exit");
      process.exit(exitCode);
    }

    // Sync local history with Bash's history for the history command
    this.syncHistory();

    // Execute command in Bash
    try {
      const result = await this.env.exec(trimmed);

      if (result.stdout) {
        process.stdout.write(result.stdout);
      }

      if (result.stderr) {
        process.stderr.write(`${colors.red}${result.stderr}${colors.reset}`);
      }
    } catch (error) {
      console.error(
        `${colors.red}Error: ${getErrorMessage(error)}${colors.reset}`,
      );
    }
  }

  private printWelcome(): void {
    console.log(`
${colors.cyan}${colors.bold}╔══════════════════════════════════════════════════════════════╗
║                    Virtual Shell v1.0                         ║
║            A simulated bash environment in TypeScript         ║
╚══════════════════════════════════════════════════════════════╝${colors.reset}

${colors.dim}Exploring: ${process.cwd()}${colors.reset}

Type ${colors.green}help${colors.reset} for available commands, ${colors.green}exit${colors.reset} to quit.
Reads from real filesystem, writes stay in memory (OverlayFs).
`);
  }

  private prompt(): void {
    this.rl.question(this.getPrompt(), async (answer) => {
      if (!this.running) return;

      await this.executeCommand(answer);
      this.prompt();
    });
  }

  async run(): Promise<void> {
    await this.initialization;
    if (this.isInteractive) {
      this.printWelcome();
      this.prompt();
    } else {
      // Non-interactive mode: read and execute line by line sequentially
      const lines: string[] = [];

      // Collect all lines first
      this.rl.on("line", (line) => {
        lines.push(line);
      });

      // Wait for all input to be read
      await new Promise<void>((resolve) => {
        this.rl.on("close", resolve);
      });

      // Execute commands sequentially
      for (const line of lines) {
        await this.executeCommand(line);
      }
    }
  }
}

// CLI argument parsing
function parseArgs(): ShellOptions {
  const args = process.argv.slice(2);
  // @banned-pattern-ignore: static keys only, never accessed with user input
  const options: ShellOptions = {}; // Network disabled by default

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--cwd") {
      if (i + 1 >= args.length) {
        console.error("Error: --cwd requires a directory argument");
        process.exit(1);
      }
      options.cwd = args[++i];
    } else if (args[i] === "--files") {
      if (i + 1 >= args.length) {
        console.error("Error: --files requires a JSON file path argument");
        process.exit(1);
      }
      const filePath = args[++i];
      try {
        const content = fs.readFileSync(filePath, "utf-8");
        const parsed: unknown = JSON.parse(content);
        if (
          parsed === null ||
          typeof parsed !== "object" ||
          Array.isArray(parsed)
        ) {
          console.error(
            `Error: --files JSON in ${filePath} must be a plain object mapping filenames to strings`,
          );
          process.exit(1);
        }
        options.files = parsed as Record<string, string>;
      } catch (error) {
        console.error(`Error reading files from ${filePath}:`, error);
        process.exit(1);
      }
    } else if (args[i] === "--network") {
      options.network = true;
    } else if (args[i] === "--no-network") {
      options.network = false;
    } else if (args[i] === "--help" || args[i] === "-h") {
      console.log(`
Usage: pnpm shell [options]

Interactive shell using OverlayFs - reads from the current directory,
writes stay in memory (copy-on-write).

Options:
  --cwd <dir>         Set initial working directory (default: /)
  --files <json-file> Seed copy-on-write files from a JSON object
  --network           Enable network access (disabled by default)
  --no-network        Disable network access (default)
  --help, -h          Show this help message

Example:
  pnpm shell
  pnpm shell --network
`);
      process.exit(0);
    }
  }

  return options;
}

// Main entry point
const options = parseArgs();
const shell = new VirtualShell(options);
void shell.run().catch((error) => {
  console.error(`Error initializing virtual shell: ${getErrorMessage(error)}`);
  process.exitCode = 1;
});
