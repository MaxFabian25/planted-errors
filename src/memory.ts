import { dlopen, FFIType, ptr } from "bun:ffi";
import * as fs from "node:fs";
import { Option } from "effect";

// The bytes of memory that the processes of a group hold together, also what the system has compressed or swapped out.
// None when the system can't tell.
export type GroupMemory = (group: number) => Option.Option<number>;

const read = (file: string) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return ""; // The process has ended.
  }
};

const linux: GroupMemory = (group) => {
  let total = 0;
  for (const pid of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) {
      continue;
    }
    // "PID (NAME) STATE PARENT GROUP ...", where NAME can hold spaces and parentheses.
    const stat = read(`/proc/${pid}/stat`);
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (Number(fields[2]) !== group) {
      continue;
    }
    const status = read(`/proc/${pid}/status`);
    for (const match of status.matchAll(/^Vm(?:RSS|Swap):\s+(\d+) kB$/gm)) {
      total += Number(match[1]) * 1024;
    }
  }
  return Option.some(total);
};

// On macOS, `ps` leaves out compressed memory, which is where a runaway test's memory goes. The footprint has it.
const darwin = (): GroupMemory => {
  const { symbols } = dlopen("/usr/lib/libproc.dylib", {
    proc_listpgrppids: {
      args: [FFIType.i32, FFIType.ptr, FFIType.i32],
      returns: FFIType.i32,
    },
    proc_pid_rusage: {
      args: [FFIType.i32, FFIType.i32, FFIType.ptr],
      returns: FFIType.i32,
    },
  });
  const pids = new Int32Array(4096);
  const usage = new BigUint64Array(12); // struct rusage_info_v0
  const FOOTPRINT = 9; // the place of ri_phys_footprint in it
  return (group) => {
    const found = symbols.proc_listpgrppids(group, ptr(pids), pids.byteLength);
    if (found < 0) {
      return Option.none();
    }
    let total = 0;
    for (const pid of pids.subarray(0, found)) {
      // A process that has ended gives an error.
      if (symbols.proc_pid_rusage(pid, 0, ptr(usage)) === 0) {
        total += Number(usage[FOOTPRINT] ?? 0n);
      }
    }
    return Option.some(total);
  };
};

const reader = (): GroupMemory => {
  if (process.platform === "linux") {
    return linux;
  }
  return process.platform === "darwin" ? darwin() : () => Option.none();
};

export const groupMemory = (): GroupMemory => {
  try {
    const bytes = reader();
    return (group) => {
      try {
        return bytes(group);
      } catch {
        return Option.none();
      }
    };
  } catch {
    return () => Option.none();
  }
};
