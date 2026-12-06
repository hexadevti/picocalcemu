"""Differential fixtures for the Cortex-M33 core: assemble instruction snippets with gas,
run each with random inputs on Unicorn's Cortex-M33 and record the resulting state.
Usage: python gen.py <out.json.gz> [cases-per-template]"""
import gzip, json, os, random, re, struct, subprocess, sys, tempfile
from unicorn import *
from unicorn.arm_const import *

OUT = sys.argv[1]
PER = int(sys.argv[2]) if len(sys.argv) > 2 else 10
random.seed(1234)

CODE = 0x10000000
RAM = 0x20000000
RAM_SIZE = 0x10000

def pattern(k):
    return ((k * 0x9E3779B1) & 0xFFFFFFFF) ^ 0x5BD1E995

RAM_INIT = b''.join(struct.pack('<I', pattern(k)) for k in range(RAM_SIZE // 4))

# ---------------------------------------------------------------- templates
# (asm, count, opts). opts: ptr=[regs that hold RAM pointers], small={reg: max}, fp=True
T = []
def t(asm, n=1, **o): T.append((asm, n, o))

# 16-bit data processing (flag-setting outside IT)
for a in ['adds r0, r1, r2', 'subs r0, r1, r2', 'adds r0, r1, #5', 'subs r0, r1, #7', 'adds r3, #200', 'subs r3, #7',
          'movs r0, #77', 'cmp r0, #5', 'cmp r0, r1', 'cmn r0, r1', 'ands r0, r1', 'eors r0, r1', 'lsls r0, r1',
          'lsrs r0, r1', 'asrs r0, r1', 'rors r0, r1', 'adcs r0, r1', 'sbcs r0, r1', 'tst r0, r1', 'rsbs r0, r1, #0',
          'orrs r0, r1', 'muls r0, r1, r0', 'bics r0, r1', 'mvns r0, r1', 'lsls r0, r1, #5', 'lsrs r0, r1, #32',
          'asrs r0, r1, #32', 'asrs r0, r1, #1', 'lsrs r0, r1, #31', 'movs r0, r1', 'add r8, r9', 'add r0, r10', 'mov r8, r1', 'mov r2, r12',
          'cmp r8, r9', 'cmp r1, r10', 'sxth r0, r1', 'sxtb r0, r1', 'uxth r0, r1', 'uxtb r0, r1', 'rev r0, r1',
          'rev16 r0, r1', 'revsh r0, r1', 'add r0, sp, #16', 'add sp, #16', 'sub sp, #16', 'add r1, sp', 'nop']:
    t(a, small={'r1': 255} if re.match(r'(lsls|lsrs|asrs|rors) r0, r1$', a) and False else {})
for a in ['lsls r0, r1', 'lsrs r0, r1', 'asrs r0, r1', 'rors r0, r1']:
    t(a, small={'r1': 40})
# 16-bit loads and stores
t('str r0, [r1, #4]', ptr=['r1']); t('ldr r0, [r1, #124]', ptr=['r1']); t('strb r0, [r1, #31]', ptr=['r1'])
t('ldrb r0, [r1, #3]', ptr=['r1']); t('strh r0, [r1, #6]', ptr=['r1']); t('ldrh r0, [r1, #62]', ptr=['r1'])
for op in ['str', 'strh', 'strb', 'ldrsb', 'ldr', 'ldrh', 'ldrb', 'ldrsh']:
    t(f'{op} r0, [r1, r2]', ptr=['r1'], small={'r2': 64})
t('str r0, [sp, #8]'); t('ldr r0, [sp, #1020]'); t('ldr r0, [pc, #8]'); t('adr r0, 1f\nnop\nnop\n1:')
t('push {r0-r3, lr}'); t('pop {r0-r3}'); t('push {r4}'); t('pop {r1, r7}')
t('ldm r1!, {r2, r3}', ptr=['r1']); t('stm r1!, {r2, r3, r4}', ptr=['r1']); t('ldm r1, {r0, r1, r2}', ptr=['r1'])
# branches
t('b 1f\nnop\nnop\n1:'); t('beq 1f\nnop\n1:'); t('bgt 1f\nnop\n1:'); t('bls 1f\nnop\n1:'); t('bvs 1f\nnop\n1:')
t('cbz r0, 1f\nnop\n1:', small={'r0': 1}); t('cbnz r0, 1f\nnop\n1:', small={'r0': 1})
t('bl 1f\nnop\n1:'); t('b.w 1f\nnop\nnop\n1:'); t('bge.w 1f\nnop\n1:'); t('blt.w 1f\n.space 2000\n1:')
t('blx r1', bx=['r1']); t('bx r1', bx=['r1'])
# IT blocks
t('ite eq\nmoveq r0, r1\nmovne r0, r2', 3)
t('itt ne\naddne r0, r0, r1\nsubne r2, r2, #1', 3)
t('itete gt\nmovgt r0, #1\nmovle r0, #2\naddgt r1, r1, #3\nsuble r1, r1, #4', 5)
t('it cc\nlslcc r0, r1, #2', 2)
t('ittt mi\nmovmi r0, #1\naddsmi.w r1, r2, r3\nmovmi r4, #4', 4)
t('ite hi\ncmphi r0, r1\ncmpls r1, r0', 3)
# 32-bit modified immediate
for a in ['add.w r0, r1, #0x00ff00ff', 'adds.w r0, r1, #0xff000000', 'subs.w r0, r1, #0x1fe00', 'rsb.w r0, r1, #100',
          'rsbs.w r0, r1, #0x55005500', 'and.w r0, r1, #0xf0f0f0f0', 'ands.w r0, r1, #0x80000000', 'ands.w r0, r1, #0x3fc',
          'orr.w r0, r1, #0x100', 'orrs.w r0, r1, #0xab', 'orn r0, r1, #0xff00', 'orns r0, r1, #0x7f000000', 'eor.w r0, r1, #0x12001200',
          'eors.w r0, r1, #0xc0000000', 'bic.w r0, r1, #0xff', 'bics.w r0, r1, #0x40000000', 'mov.w r0, #0x80000000',
          'movs.w r0, #0xc0000000', 'movs.w r0, #0', 'mvn.w r0, #0xff', 'mvns.w r0, #0x80000000', 'tst.w r1, #0x80000000',
          'teq.w r1, #0xff00ff00', 'cmp.w r1, #0x1000', 'cmn.w r1, #0x2', 'adc.w r0, r1, #0x10000', 'adcs.w r0, r1, #0xffffffff',
          'sbc.w r0, r1, #3', 'sbcs.w r0, r1, #0x80000000', 'addw r0, r1, #4095', 'subw r0, r1, #1234', 'movw r0, #0xbeef',
          'movt r0, #0xdead', 'add.w r0, sp, #0x400', 'sub.w sp, sp, #8', 'addw r0, pc, #100', 'subw r0, pc, #6']:
    t(a)
# 32-bit shifted register
for a in ['add.w r0, r1, r2, lsl #3', 'adds.w r0, r1, r2, asr #31', 'subs.w r0, r1, r2, ror #7', 'ands.w r0, r1, r2, lsr #32',
          'orrs.w r0, r1, r2, rrx', 'mov.w r0, r1, lsl #4', 'asrs.w r0, r1, #5', 'lsrs.w r0, r1, #1', 'mvns.w r0, r1, ror #3',
          'teq.w r1, r2, lsl #1', 'tst.w r1, r2, lsr #3', 'pkhbt r0, r1, r2, lsl #8', 'pkhtb r0, r1, r2, asr #16', 'pkhtb r0, r1, r2, asr #32',
          'rsbs.w r0, r1, r2, lsl #2', 'adcs.w r0, r1, r2', 'sbcs.w r0, r1, r2, asr #2', 'orn r0, r1, r2, lsl #9', 'orns r0, r1, r2',
          'bics.w r0, r1, r2, asr #12', 'eors.w r0, r1, r2, ror #31', 'cmp.w r1, r2, lsl #4', 'cmn.w r1, r2, asr #1', 'sub.w r0, sp, r2, lsl #2',
          'movs.w r0, r1, rrx', 'add.w r10, r11, r12, lsl #31']:
    t(a)
# register-controlled shifts
for a in ['lsl.w r0, r1, r2', 'lsls.w r0, r1, r2', 'lsr.w r0, r1, r2', 'asrs.w r0, r1, r2', 'rors.w r0, r1, r2', 'ror.w r0, r1, r2']:
    t(a, small={'r2': 70})
# extend
for a in ['sxtb.w r0, r1, ror #8', 'sxth.w r0, r1', 'uxtb.w r0, r1, ror #24', 'uxth.w r0, r1, ror #16', 'sxtab r0, r1, r2, ror #8',
          'sxtah r0, r1, r2, ror #16', 'uxtab r0, r1, r2', 'uxtah r0, r1, r2, ror #24', 'sxtb16 r0, r1, ror #8', 'uxtb16 r0, r1',
          'sxtab16 r0, r1, r2', 'uxtab16 r0, r1, r2, ror #8']:
    t(a)
# parallel add/sub
for pre in ['s', 'q', 'sh', 'u', 'uq', 'uh']:
    for op in ['add8', 'add16', 'asx', 'sub8', 'sub16', 'sax']:
        t(f'{pre}{op} r0, r1, r2')
for a in ['qadd r0, r1, r2', 'qdadd r0, r1, r2', 'qsub r0, r1, r2', 'qdsub r0, r1, r2', 'rev.w r0, r1', 'rev16.w r0, r1', 'rbit r0, r1',
          'revsh.w r0, r1', 'sel r0, r1, r2', 'clz r0, r1']:
    t(a)
# multiplies and divides
for a in ['mul.w r0, r1, r2', 'mla r0, r1, r2, r3', 'mls r0, r1, r2, r3', 'smulbb r0, r1, r2', 'smulbt r0, r1, r2', 'smultb r0, r1, r2',
          'smultt r0, r1, r2', 'smlabb r0, r1, r2, r3', 'smlatt r0, r1, r2, r3', 'smlabt r0, r1, r2, r3', 'smlad r0, r1, r2, r3',
          'smladx r0, r1, r2, r3', 'smuad r0, r1, r2', 'smuadx r0, r1, r2', 'smlsd r0, r1, r2, r3', 'smlsdx r0, r1, r2, r3', 'smusd r0, r1, r2',
          'smusdx r0, r1, r2', 'smulwb r0, r1, r2', 'smulwt r0, r1, r2', 'smlawb r0, r1, r2, r3', 'smlawt r0, r1, r2, r3', 'smmul r0, r1, r2',
          'smmulr r0, r1, r2', 'smmla r0, r1, r2, r3', 'smmlar r0, r1, r2, r3', 'smmls r0, r1, r2, r3', 'smmlsr r0, r1, r2, r3',
          'usad8 r0, r1, r2', 'usada8 r0, r1, r2, r3', 'smull r0, r1, r2, r3', 'umull r0, r1, r2, r3', 'smlal r0, r1, r2, r3',
          'umlal r0, r1, r2, r3', 'smlalbb r0, r1, r2, r3', 'smlalbt r0, r1, r2, r3', 'smlaltb r0, r1, r2, r3', 'smlaltt r0, r1, r2, r3',
          'smlald r0, r1, r2, r3', 'smlaldx r0, r1, r2, r3', 'smlsld r0, r1, r2, r3', 'smlsldx r0, r1, r2, r3', 'umaal r0, r1, r2, r3',
          'sdiv r0, r1, r2', 'udiv r0, r1, r2']:
    t(a)
t('sdiv r0, r1, r2', small={'r2': 3}); t('udiv r0, r1, r2', small={'r2': 3})
# bitfields and saturation
for a in ['sbfx r0, r1, #3, #9', 'sbfx r0, r1, #0, #32', 'ubfx r0, r1, #31, #1', 'ubfx r0, r1, #4, #20', 'bfi r0, r1, #4, #8',
          'bfi r0, r1, #0, #32', 'bfc r0, #8, #16', 'bfc r0, #0, #32', 'ssat r0, #8, r1', 'ssat r0, #16, r1, asr #3', 'ssat r0, #1, r1',
          'ssat r0, #32, r1, lsl #4', 'usat r0, #7, r1, lsl #2', 'usat r0, #0, r1', 'usat r0, #31, r1, asr #1', 'ssat16 r0, #8, r1',
          'usat16 r0, #4, r1', 'ssat16 r0, #16, r1', 'usat16 r0, #15, r1']:
    t(a, small={'r1': 0} if 'xx' in a else {})
# 32-bit loads and stores
P = ['r1']
for a in ['ldr.w r0, [r1, #4092]', 'ldr r0, [r1, #-200]', 'ldr r0, [r1, #4]!', 'ldr r0, [r1], #-4', 'ldrb.w r0, [r1, #255]',
          'ldrsb.w r0, [r1, #-3]', 'ldrh.w r0, [r1, #2]', 'ldrsh.w r0, [r1, #-6]!', 'ldrsb r0, [r1], #1', 'str.w r0, [r1, #2044]',
          'str r0, [r1, #-4]!', 'str r0, [r1], #12', 'strb.w r0, [r1, #-1]', 'strh r0, [r1, #-2]', 'strh r0, [r1], #2',
          'ldrd r2, r3, [r1, #8]', 'strd r2, r3, [r1, #-16]!', 'ldrd r2, r3, [r1], #8', 'ldrd r2, r3, [r1, #-1020]', 'strd r2, r3, [r1], #-4',
          'ldm.w r1!, {r2, r3, r4, r8}', 'stmdb r1!, {r2, r3, r12, lr}', 'ldmdb r1, {r2-r5}', 'stm.w r1, {r0, r2, r4}',
          'ldr.w r0, [r1, #1]', 'ldrh.w r0, [r1, #3]', 'str.w r0, [r1, #2]', 'strh.w r0, [r1, #1]', 'ldrt r0, [r1, #4]', 'strbt r0, [r1, #8]']:
    t(a, ptr=P)
for op in ['ldr.w', 'ldrb.w', 'ldrh.w', 'ldrsb.w', 'ldrsh.w', 'str.w', 'strb.w', 'strh.w']:
    t(f'{op} r0, [r1, r2, lsl #2]', ptr=P, small={'r2': 100})
t('push.w {r4-r11, lr}'); t('pop.w {r4-r11}'); t('push.w {r8}'); t('pop.w {r9}')
t('ldr.w r0, [pc, #-4]'); t('ldr.w r0, [pc, #12]'); t('ldrd r0, r1, [pc, #8]')
t('tbb [pc, r0]\n.byte 2, 5, 9, 1\nnop', small={'r0': 3}); t('tbh [pc, r0, lsl #1]\n.hword 2, 300, 7, 1\nnop', small={'r0': 3})
t('ldrex r0, [r1]\nstrex r2, r3, [r1]', 2, ptr=P); t('ldrex r0, [r1, #8]', ptr=P); t('strex r2, r3, [r1]', ptr=P)
t('ldrexb r0, [r1]\nstrexb r2, r3, [r1]', 2, ptr=P); t('ldrexh r0, [r1]\nstrexh r2, r3, [r1]', 2, ptr=P)
t('ldrex r0, [r1]\nclrex\nstrex r2, r3, [r1]', 3, ptr=P)
t('lda r0, [r1]', ptr=P); t('stl r0, [r1]', ptr=P); t('ldab r0, [r1]', ptr=P); t('stlh r0, [r1]', ptr=P)
t('pld [r1, #8]', ptr=P)
# hints, barriers, special registers
for a in ['nop.w', 'dmb', 'dsb', 'isb', 'clrex', 'yield', 'mrs r0, apsr', 'msr apsr_nzcvq, r1', 'msr apsr_g, r1', 'msr apsr_nzcvqg, r1']:
    t(a)

# FP
F = dict(fp=True)
for op in ['vadd', 'vsub', 'vmul', 'vnmul', 'vdiv', 'vmla', 'vmls', 'vnmla', 'vnmls', 'vfma', 'vfms', 'vfnma', 'vfnms', 'vmaxnm', 'vminnm']:
    t(f'{op}.f32 s0, s1, s2', **F); t(f'{op}.f32 s17, s30, s3', **F)
for op in ['vabs', 'vneg', 'vsqrt', 'vmov', 'vrintr', 'vrintz', 'vrintx', 'vrinta', 'vrintn', 'vrintp', 'vrintm']:
    t(f'{op}.f32 s0, s1', **F); t(f'{op}.f32 s31, s16', **F)
for a in ['vmov.f32 s0, #1.5', 'vmov.f32 s9, #-0.125', 'vmov.f32 s20, #31.0', 'vcmp.f32 s0, s1', 'vcmpe.f32 s0, s1', 'vcmp.f32 s7, #0',
          'vcmpe.f32 s0, #0', 'vcvt.s32.f32 s0, s1', 'vcvt.u32.f32 s0, s1', 'vcvtr.s32.f32 s0, s1', 'vcvtr.u32.f32 s3, s9',
          'vcvt.f32.s32 s0, s1', 'vcvt.f32.u32 s0, s1', 'vcvt.s32.f32 s0, s0, #16', 'vcvt.u16.f32 s0, s0, #8', 'vcvt.s16.f32 s5, s5, #1',
          'vcvt.f32.s16 s0, s0, #4', 'vcvt.f32.u32 s0, s0, #20', 'vcvt.f32.u16 s3, s3, #16', 'vcvt.u32.f32 s1, s1, #32',
          'vcvtb.f32.f16 s0, s1', 'vcvtt.f32.f16 s0, s1', 'vcvtb.f16.f32 s0, s1', 'vcvtt.f16.f32 s0, s1',
          'vcvta.s32.f32 s0, s1', 'vcvtn.u32.f32 s0, s1', 'vcvtp.s32.f32 s0, s1', 'vcvtm.u32.f32 s0, s1', 'vcvtn.s32.f32 s2, s3',
          'vseleq.f32 s0, s1, s2', 'vselvs.f32 s0, s1, s2', 'vselge.f32 s0, s1, s2', 'vselgt.f32 s20, s21, s22',
          'vmov s0, r1', 'vmov r0, s1', 'vmov s31, r12', 'vmov r0, r1, s2, s3', 'vmov s2, s3, r0, r1', 'vmov r0, r1, d3',
          'vmov d3, r0, r1', 'vmov d15, r2, r3', 
          'vmrs r0, fpscr', 'vmsr fpscr, r0', 'vcmp.f32 s0, s1\nvmrs APSR_nzcv, fpscr', 'vmov.f32 s0, s1\nvmov.f32 s2, s3']:
    t(a, n=a.count('\n') + 1, **F)
for a in ['vldr s0, [r1, #8]', 'vstr s3, [r1, #-4]', 'vldr d1, [r1]', 'vstr d2, [r1, #16]', 'vldmia r1!, {s0-s4}',
          'vstmdb r1!, {d0-d2}', 'vldmia r1, {d4-d7}', 'vstmia r1, {s5-s9}', 'vldmdb r1!, {s1}', 'vstmia r1!, {d15}']:
    t(a, ptr=['r1'], **F)
for a in ['vpush {s0-s3}', 'vpop {s4-s7}', 'vpush {d8-d9}', 'vpop {d0-d1}', 'vldr s0, [pc, #8]', 'vldr d0, [pc, #-4]']:
    t(a, **F)

# ---------------------------------------------------------------- assemble
src = ['.syntax unified', '.thumb', '.text']
for i, (asm, n, o) in enumerate(T):
    src += ['.balign 4', f'T{i}:', asm, f'E{i}:', 'nop', 'nop']
tmp = tempfile.mkdtemp()
with open(os.path.join(tmp, 'a.s'), 'w') as f:
    f.write('\n'.join(src) + '\n')
subprocess.run(['arm-none-eabi-as', '-mcpu=cortex-m33', '-mfpu=fpv5-sp-d16', '-mfloat-abi=hard', '-o', 'a.o', 'a.s'], cwd=tmp, check=True)
subprocess.run(['arm-none-eabi-objcopy', '-O', 'binary', 'a.o', 'a.bin'], cwd=tmp, check=True)
syms = {}
for line in subprocess.run(['arm-none-eabi-nm', 'a.o'], cwd=tmp, check=True, capture_output=True, text=True).stdout.splitlines():
    v, _, name = line.split()
    syms[name] = int(v, 16)
blob = open(os.path.join(tmp, 'a.bin'), 'rb').read()

# ---------------------------------------------------------------- inputs
INTS = [0, 1, 2, 0xffffffff, 0x7fffffff, 0x80000000, 0x80000001, 0xffff, 0x8000, 0x7fff, 0xff, 0x80, 0x7f, 31, 32, 33, 0xfffffffe]
FLOATS = [0, 0x80000000, 0x3f800000, 0xbf800000, 0x3f000000, 0x3fc00000, 0x40200000, 0xc0200000, 0x7f800000, 0xff800000, 0x7fc00000,
          0x7f800001, 0xffc12345, 0x7fa00000, 0x00000001, 0x007fffff, 0x80400000, 0x7f7fffff, 0x00800000, 0x4f000000, 0xcf000000, 0x4f800000,
          0x3effffff, 0x47800000, 0x477fe000, 0x38800000, 0x33800000, 0x4b000001, 0x3eaaaaab, 0xc6f00000]

def rint():
    r = random.random()
    if r < 0.35: return random.choice(INTS)
    if r < 0.5: return random.randrange(0, 256)
    if r < 0.6: return (-random.randrange(1, 256)) & 0xffffffff
    return random.getrandbits(32)

def rfloat():
    r = random.random()
    if r < 0.4: return random.choice(FLOATS)
    if r < 0.8: return struct.unpack('<I', struct.pack('<f', random.uniform(-1, 1) * 10 ** random.randint(-8, 9)))[0]
    if r < 0.9: return struct.unpack('<I', struct.pack('<f', float(random.randint(-70000, 70000)) / random.choice([1, 2, 4, 8])))[0]
    return random.getrandbits(32)

REGS = [UC_ARM_REG_R0 + i for i in range(13)]
SREGS = [UC_ARM_REG_S0 + i for i in range(32)]

ENTRY = CODE + 0x100

def run(asm, code_bytes, pre, length, n, regs, sp, lr, xpsr, s, fpscr):
    mu = Uc(UC_ARCH_ARM, UC_MODE_THUMB | UC_MODE_MCLASS)
    mu.ctl_set_cpu_model(UC_CPU_ARM_CORTEX_M33)
    mu.mem_map(CODE, 0x10000)
    mu.mem_map(RAM, RAM_SIZE)
    mu.mem_write(ENTRY - pre, code_bytes)
    mu.mem_write(RAM, RAM_INIT)
    for r, v in zip(REGS, regs): mu.reg_write(r, v)
    mu.reg_write(UC_ARM_REG_SP, sp)
    mu.reg_write(UC_ARM_REG_LR, lr)
    mu.reg_write(UC_ARM_REG_XPSR_NZCVQG, xpsr)
    for r, v in zip(SREGS, s): mu.reg_write(r, v)
    mu.reg_write(UC_ARM_REG_CONTROL, 0xc)  # FPCA|SFPA: an FP context is active, so FPSCR is kept
    mu.reg_write(UC_ARM_REG_FPSCR, fpscr)
    # Unicorn's instruction count is unreliable in IT blocks (neither the IT nor skipped
    # instructions are counted), so straight-line IT snippets run to their end address instead.
    if any(re.match(r'it[te]*\s', line) for line in asm.split('\n')):
        mu.emu_start(ENTRY | 1, ENTRY + length)
    else:
        mu.emu_start(ENTRY | 1, CODE + 0x10000, count=n)
    regs2 = [mu.reg_read(r) & 0xffffffff for r in REGS]
    out = dict(r=regs2, sp=mu.reg_read(UC_ARM_REG_SP), lr=mu.reg_read(UC_ARM_REG_LR), pc=mu.reg_read(UC_ARM_REG_PC),
               xpsr=mu.reg_read(UC_ARM_REG_XPSR) & 0xf80f0000, s=[mu.reg_read(r) & 0xffffffff for r in SREGS],
               fpscr=mu.reg_read(UC_ARM_REG_FPSCR) & 0xffffffff)
    ram = mu.mem_read(RAM, RAM_SIZE)
    mem = []
    for k in range(RAM_SIZE // 4):
        if ram[4 * k:4 * k + 4] != RAM_INIT[4 * k:4 * k + 4]:
            mem.append([RAM + 4 * k, struct.unpack('<I', ram[4 * k:4 * k + 4])[0]])
    out['mem'] = mem
    return out

cases = []
skipped = []
for i, (asm, n, o) in enumerate(T):
    start = syms[f'T{i}']
    end = syms[f'E{i}']
    # the code area holds the snippet followed by the rest of the blob (for literal loads / tables)
    pre = min(start, 32)
    code_bytes = blob[start - pre:end + 64]
    for c in range(PER):
        regs = [rint() for _ in range(13)]
        for r in o.get('ptr', []):
            regs[int(r[1:])] = RAM + 0x2000 + 4 * random.randrange(0, 0x2000)
        for r, mx in o.get('small', {}).items():
            regs[int(r[1:])] = random.randrange(0, mx + 1)
        for r in o.get('bx', []):
            regs[int(r[1:])] = (CODE + 0x800 + 2 * random.randrange(0, 100)) | 1
        sp = RAM + 0x8000 - 8 * random.randrange(0, 64)
        lr = rint()
        xpsr = (random.getrandbits(5) << 27) | (random.getrandbits(4) << 16)
        s = [rfloat() for _ in range(32)] if o.get('fp') else [0] * 32
        fpscr = 0
        if o.get('fp'):
            fpscr = random.getrandbits(4) << 28
            if c % 3 == 1: fpscr |= random.randrange(0, 4) << 22
            if c % 5 == 2: fpscr |= 1 << 25
            if c % 7 == 3: fpscr |= 1 << 24
        try:
            out = run(asm, code_bytes, pre, end - start, n, regs, sp, lr, xpsr, s, fpscr)
        except UcError as e:
            skipped.append(f'{asm!r}: {e}')
            continue
        cases.append(dict(asm=asm, code=code_bytes.hex(), pre=pre, n=n, r=regs, sp=sp, lr=lr, xpsr=xpsr,
                          s=s if o.get('fp') else None, fpscr=fpscr, out=out))

with gzip.open(OUT, 'wt') as f:
    json.dump(dict(entry=ENTRY, ram=RAM, ramSize=RAM_SIZE, blob=None, cases=cases), f)
print(f'{len(T)} templates, {len(cases)} cases, {len(skipped)} skipped')
for s_ in skipped[:40]: print('  skip', s_)
