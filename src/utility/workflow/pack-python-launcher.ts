// Linux x86-64 ABI. The approved image must contain CPython and libseccomp.so.2.
export const PACK_PYTHON = '/usr/local/bin/python3'
export const PACK_PYTHON_LAUNCHER = String.raw`
import base64, ctypes as c, io, json, os, resource, signal, sys

import time

# PID 1 is a trusted watchdog. The guest is the only other process.
libc = c.CDLL(None)
if os.getpid() != 1 or libc.prctl(4, 0, 0, 0, 0): # PR_SET_DUMPABLE
    raise SystemExit(125)
wall, cpu = map(int, sys.argv[1:])
deadline = time.monotonic() + wall / 1000
guest = os.fork()
if guest:
    while time.monotonic() < deadline:
        done, status = os.waitpid(guest, os.WNOHANG)
        if done:
            code = os.waitstatus_to_exitcode(status)
            os._exit(code if code >= 0 else 128 - code)
        time.sleep(0.005)
    os.kill(guest, signal.SIGKILL)
    os._exit(124)

header = sys.stdin.buffer.read(4)
size = int.from_bytes(header, 'big')
if len(header) != 4 or not 0 < size < 900000:
    raise SystemExit(125)
frame = sys.stdin.buffer.read(size)
if len(frame) != size:
    raise SystemExit(125)
program, argv, stdin = json.loads(frame)
program = base64.b64decode(program, validate=True)
stdin = base64.b64decode(stdin, validate=True)
resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu))
resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
os.environ.clear()

# Stack a filter on Docker's default seccomp profile before any guest code runs.
sec = c.CDLL('libseccomp.so.2')
sec.seccomp_init.argtypes = [c.c_uint32]
sec.seccomp_init.restype = c.c_void_p
sec.seccomp_syscall_resolve_name.argtypes = [c.c_char_p]
sec.seccomp_rule_add.argtypes = [c.c_void_p, c.c_uint32, c.c_int, c.c_uint]
sec.seccomp_load.argtypes = [c.c_void_p]
ctx = sec.seccomp_init(0x7fff0000) # SCMP_ACT_ALLOW
if not ctx:
    raise SystemExit(125)
for name in ('socket socketpair io_uring_setup io_uring_enter io_uring_register '
             'execve execveat clone clone3 fork vfork kill tkill tgkill pidfd_send_signal '
             'rt_sigqueueinfo rt_tgsigqueueinfo ptrace process_vm_readv process_vm_writev pidfd_getfd '
             'shmget shmat shmdt shmctl semget semop semtimedop semctl '
             'msgget msgsnd msgrcv msgctl mq_open mq_unlink mq_timedsend mq_timedreceive '
             'mq_notify mq_getsetattr').split():
    number = sec.seccomp_syscall_resolve_name(name.encode())
    if number < 0 or sec.seccomp_rule_add(ctx, 0x00050001, number, 0):
        raise SystemExit(125)
if sec.seccomp_load(ctx):
    raise SystemExit(125)

sys.argv = ['<pack>', *argv]
sys.stdin = sys.__stdin__ = io.TextIOWrapper(io.BytesIO(stdin), encoding='utf-8')
exec(compile(program, '<pack>', 'exec'), {'__name__': '__main__', '__file__': '<pack>'})
`
