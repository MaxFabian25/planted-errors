import { Option } from "effect";

// The numbers of the system calls that the filter names, by processor.
const SYSTEMS: Partial<
  Record<
    NodeJS.Architecture,
    {
      readonly audit: number;
      readonly socket: number;
      readonly socketpair: number;
      readonly keys: ReadonlyArray<number>;
    }
  >
> = {
  x64: { audit: 0xc000003e, socket: 41, socketpair: 53, keys: [248, 249, 250] },
  arm64: {
    audit: 0xc00000b7,
    socket: 198,
    socketpair: 199,
    keys: [217, 218, 219],
  },
};
const IO_URING_SETUP = 425;
const X32_CALLS = 0x40000000;

const AF_UNIX = 1;
const AF_INET = 2;
const AF_INET6 = 10;
const AF_NETLINK = 16;
const SOCK_STREAM = 1;
const SOCK_SEQPACKET = 5;
const EAFNOSUPPORT = 97;
const ENOSYS = 38;

// Where the kernel shows the filter a call's number, the processor's and the low half of an argument.
const NUMBER = 0;
const AUDIT = 4;
const argument = (index: number) => 16 + 8 * index;

type Step = readonly [code: number, yes: number, no: number, value: number];
const load = (from: number): Step => [0x20, 0, 0, from];
const and = (mask: number): Step => [0x54, 0, 0, mask];
const give = (value: number): Step => [0x06, 0, 0, value];
const ALLOW = give(0x7fff0000);
const refuse = (error: number) => give(0x00050000 + error);
// Each block ends the filter, so what follows still sees the value that was compared.
const when = (value: number, block: ReadonlyArray<Step>): Array<Step> => [
  [0x15, 0, block.length, value],
  ...block,
];
const atLeast = (value: number, block: ReadonlyArray<Step>): Array<Step> => [
  [0x35, 0, block.length, value],
  ...block,
];

// A filter for what no namespace separates: the kernel's keys, and sockets to a virtual machine's host. io_uring opens
// sockets past a filter, so it is refused too. Without Unix sockets, a run can't reach those of other programs either.
export const systemCallFilter = (unixSockets: boolean) =>
  Option.map(
    Option.fromUndefinedOr(SYSTEMS[process.arch]),
    ({ audit, keys, socket, socketpair }) => {
      const families = [
        AF_INET,
        AF_INET6,
        AF_NETLINK,
        ...(unixSockets ? [AF_UNIX] : []),
      ];
      const steps = [
        load(AUDIT),
        ...when(audit, [
          load(NUMBER),
          ...atLeast(X32_CALLS, [refuse(ENOSYS)]),
          ...[...keys, IO_URING_SETUP].flatMap((call) =>
            when(call, [refuse(ENOSYS)]),
          ),
          ...when(socket, [
            load(argument(0)),
            ...families.flatMap((family) => when(family, [ALLOW])),
            refuse(EAFNOSUPPORT),
          ]),
          // A pair of datagram sockets can send to any name, and Linux makes one for SOCK_RAW too.
          ...(unixSockets
            ? []
            : when(socketpair, [
                load(argument(1)),
                and(0xf),
                ...[SOCK_STREAM, SOCK_SEQPACKET].flatMap((type) =>
                  when(type, [ALLOW]),
                ),
                refuse(EAFNOSUPPORT),
              ])),
          ALLOW,
        ]),
        // A program for another processor, such as a 32-bit one, has other numbers.
        refuse(ENOSYS),
      ];
      const bytes = new DataView(new ArrayBuffer(8 * steps.length));
      for (const [at, [code, yes, no, value]] of steps.entries()) {
        bytes.setUint16(8 * at, code, true);
        bytes.setUint8(8 * at + 2, yes);
        bytes.setUint8(8 * at + 3, no);
        bytes.setUint32(8 * at + 4, value, true);
      }
      return new Uint8Array(bytes.buffer);
    },
  );
