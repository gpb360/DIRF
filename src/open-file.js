// Opens a saved file with the program that the system uses for it.
import { spawn } from "node:child_process";
import { win32 } from "node:path";
import { pathToFileURL } from "node:url";

// `start` is a cmd.exe builtin, not a program, so spawn cannot find it. The
// Windows file handler needs no shell, so a path with spaces, `&` or `%` is
// safe. The file URL encodes those characters on every platform.
export function openCommand(filePath, platform = process.platform, env = process.env) {
  const url = pathToFileURL(filePath, { windows: platform === "win32" }).href;
  if (platform === "win32") {
    const system = win32.join(env.SystemRoot || "C:\\Windows", "System32");
    return { url, command: win32.join(system, "rundll32.exe"), args: [`${win32.join(system, "url.dll")},FileProtocolHandler`, url] };
  }
  return { url, command: platform === "darwin" ? "open" : "xdg-open", args: [url] };
}

// The file is saved before this runs, so a missing opener is a note, not a
// failed command.
export function openFile(filePath, { platform = process.platform, env = process.env, log = console.log, warn = console.error } = {}) {
  const { url, command, args } = openCommand(filePath, platform, env);
  const failed = (error) => warn(`Could not open the page (${error.code || error.message}). Open this file yourself: ${filePath}`);
  try {
    // spawn reports a missing program through "error" and throws for some
    // other faults.
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.once("spawn", () => log(`Opened: ${url}`));
    child.once("error", failed);
    child.unref();
  } catch (error) { failed(error); }
}
