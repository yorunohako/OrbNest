import test from 'node:test';
import assert from 'node:assert/strict';
import { parseGjf, patchGjf, makeGjf, makeStabilityGjf } from '../ui/gjf.mjs';
import * as gjf from '../ui/gjf.mjs';
import { removeHydrogen } from '../ui/molecule.mjs';

// All inputs are hand-written parser fixtures, not archived calculations.
const raw = [
  '\uFEFF%oldchk=D:\\archive\\seed.chk', ' %NProcShared = 4   ', '%mem=2GB', '%chk=state.chk',
  '#P Opt=(Tight,CalcFC) B3LYP/6-31+G(d,p)', '  Freq Guess=Read', '', 'sample', '', '0   1',
  '8   0.0 0 0', 'H  -1 +9.6D-1 0 0', '1  -.24 .93 0', '',
  'B 17 18 F', '', 'C 0', 'fixture', '****', '', '', '--Link1--',
  '%nprocshared=4', '#P HF/Gen Geom=AllCheck', '', ''
].join('\r\n');
const water = {
  atoms: [
    { id: 'O1', element: 'O', x: 0, y: 0, z: 0 },
    { id: 'H2', element: 'H', x: 0.96, y: 0, z: 0, freeze: -1 },
    { id: 'H3', element: 'H', x: -0.24, y: 0.93, z: 0 }
  ],
  bonds: [{ a: 'O1', b: 'H2', order: 1 }, { a: 'O1', b: 'H3', order: 1 }]
};
const settings = {
  charge: 0, multiplicity: 1, cores: 4, memMB: 2048, method: 'B3LYP', basis: '6-31+G(d,p)',
  route: 'Opt=(Tight,CalcFC) Freq Guess=Read'
};

test('Guess=Read with explicit geometry keeps all coordinates, IDs and first-step settings', () => {
  const parsed = parseGjf(raw);
  assert.deepEqual(parsed.settings, settings);
  assert.equal(parsed.allCheck, false);
  assert.deepEqual(parsed.mol.atoms, water.atoms);
  assert.equal(parsed.mol.bonds.length, 2);
  assert.equal(parsed.mol.bondsInferred, true);
  assert.equal(parsed.chk, 'state.chk');
  assert.equal(parsed.oldchk, 'D:\\archive\\seed.chk');
  assert.deepEqual(parsed.errors, []);
  assert.match(parsed.issues.join(' '), /路径/);
  assert.match(parsed.issues.join(' '), /Link1/);
});

test('round-trip and CPU edit preserve BOM, spacing, old paths, constraints and later steps', () => {
  assert.equal(patchGjf(raw, {}), raw);
  assert.equal(patchGjf(raw, settings), raw);
  const edited = patchGjf(raw, { cores: 8 });
  assert.ok(edited.includes('B 17 18 F'));
  assert.equal(edited, raw.replace(' = 4', ' = 8'));
});

test('edits only the requested settings even when the method follows other keywords', () => {
  const patch = { charge: -1, multiplicity: 2, memMB: 500, method: 'UB3LYP', basis: 'def2SVP' };
  assert.equal(patchGjf(raw, patch), raw.replace('2GB', '500MB').replace('0   1', '-1   2')
    .replace('B3LYP/6-31+G(d,p)', 'UB3LYP/def2SVP'));
  const edited = patchGjf(raw, { route: 'Opt Freq' });
  assert.deepEqual(parseGjf(edited).settings, { ...settings, route: 'Opt Freq' });
  assert.ok(edited.endsWith(raw.slice(raw.indexOf('sample'))));
  assert.throws(() => patchGjf(raw, { route: 'Geom=AllCheck' }), /坐标|几何/);
});

test('insert missing headers but never silently choose between duplicate references', () => {
  const bare = '\uFEFF# HF/STO-3G\n\ntitle\n\n0 2\nH 0 0 0\n\n';
  assert.equal(parseGjf(bare).settings.cores, undefined);
  const edited = patchGjf(bare, { cores: 2, memMB: 128 });
  assert.equal(edited, '\uFEFF%nprocshared=2\n%mem=128MB\n' + bare.slice(1));
  const conflict = '%nproc=4\n%nprocshared=8\n' + bare.slice(1);
  assert.match(parseGjf(conflict).issues.join(' '), /重复|冲突/);
  assert.throws(() => patchGjf(conflict, { cores: 16 }), /重复|冲突/);
});

test('edits a single coordinate without rewriting atomic numbers or freeze flags', () => {
  const moved = structuredClone(water);
  moved.atoms[1].x = 1.01;
  assert.equal(patchGjf(raw, { mol: moved }), raw.replace('+9.6D-1', '1.01'));
  moved.atoms.shift();
  assert.throws(() => patchGjf(raw, { mol: moved }), /原子/);
});

test('AllCheck does not invent charge, title or geometry from supplemental lines', () => {
  const chk = '%chk=state.chk\n#p HF/Gen Geom=(AllCheck,NoCrowd) Guess=Read\n\nO 0\nSTO-3G\n****\n\n';
  const parsed = parseGjf(chk);
  assert.equal(parsed.allCheck, true);
  assert.equal(parsed.mol, null);
  assert.equal(parsed.settings.charge, undefined);
  assert.ok(parsed.locked.includes('charge') && parsed.locked.includes('mol'));
  assert.throws(() => patchGjf(chk, { charge: 0 }), /AllCheck/);
  assert.equal(patchGjf(chk, { cores: 8 }).slice(-chk.length), chk);
  const check = parseGjf('#p HF/STO-3G Geom=Check\n\nTitle\n\n-1 2\n\n');
  assert.equal(check.allCheck, false);
  assert.equal(check.settings.charge, -1);
  assert.equal(check.mol, null);
  assert.match(check.issues.join(' '), /检查点/);
});

test('ambiguous and unsupported inputs remain editable as raw text with a diagnosis', () => {
  for (const input of [
    'not a gjf', raw.replace('8   0.0 0 0', 'O'), raw.replace('Guess=Read', 'Units=Bohr'),
    raw.replace('1  -.24 .93 0', 'X 0 1 0'), raw.replace('-.24', 'NaN')
  ]) {
    assert.equal(parseGjf(input).mol, null);
    assert.ok(parseGjf(input).issues.length);
    assert.equal(patchGjf(input, {}), input);
    assert.throws(() => patchGjf(input, { mol: water }));
  }
  const unknown = raw.replace('B3LYP/6-31+G(d,p)', 'ONIOM(HF/STO-3G:UFF)');
  assert.match(parseGjf(unknown).issues.join(' '), /方法/);
  assert.throws(() => patchGjf(unknown, { method: 'HF' }), /方法/);
  assert.equal(patchGjf(unknown, { cores: 8 }), unknown.replace(' = 4', ' = 8'));
});

test('resource, spin, file and geometry issues are surfaced', () => {
  const bad = raw.replace(' = 4', ' = 0').replace('2GB', '-2GB').replace('0   1', '0   2');
  const issues = parseGjf(bad).errors.join(' ');
  for (const pattern of [/核数/, /内存/, /多重度/]) assert.match(issues, pattern);
  assert.match(parseGjf('# HF/STO-3G Guess=Read\n\ntitle\n\n0 1\n\n').issues.join(' '), /检查点/);
  for (const change of [{ cores: -1 }, { memMB: 0 }, { multiplicity: 0 }, { charge: 1.5 },
    { method: 'HF\n%chk=c' }, { basis: 'gen freq' }, { route: 'Opt\n--Link1--' }]) {
    assert.throws(() => patchGjf(raw, change));
  }
});

const fresh = { ...settings, route: 'Opt=(Tight, CalcFC) Freq SCF=(Tight,XQC) NoSymm' };
test('new inputs use local checkpoint names, never inherited paths or atom IDs as coordinates', () => {
  const text = makeGjf(water, { ...fresh, chk: 'D:\\old.chk' }, 'step-A');
  assert.match(text, /^%chk=step-A\.chk$/m);
  assert.doesNotMatch(text, /old|[\\:]/);
  assert.ok(text.endsWith('\n\n'));
  const parsed = parseGjf(text);
  assert.deepEqual(parsed.mol.atoms, water.atoms);
  assert.deepEqual(parsed.settings, fresh);
  assert.deepEqual(parsed.issues, []);
  assert.notEqual(makeGjf(water, fresh, 'step-B'), text);
});

test('stability draft reads only the matching checkpoint and preserves independent options', () => {
  const text = makeStabilityGjf(fresh, 'step-A');
  assert.match(text, /^%oldchk=step-A\.chk$/m);
  assert.match(text, /^%chk=step-A-stable\.chk$/m);
  assert.match(text, /Stable=Opt Geom=AllCheck Guess=Read/);
  assert.doesNotMatch(text, /Freq|Opt=|\n0 1|CalcFC/i);
  assert.ok(text.endsWith('\n\n'));
  const parsed = parseGjf(text);
  assert.equal(parsed.mol, null);
  assert.equal(parsed.allCheck, true);
  assert.equal(parsed.settings.method, 'B3LYP');
  assert.match(parsed.settings.route, /SCF=\(Tight,XQC\) NoSymm/);
});

test('invalid drafts cannot imply a valid structure or a resolved checkpoint', () => {
  assert.throws(() => makeGjf(water, settings, 'a'), /Guess=Read|检查点/);
  for (const change of [{ route: 'Geom=AllCheck' }, { route: '@D:\\old.dat' },
    { multiplicity: 2 }, { cores: 0 }, { memMB: 0 }, { basis: '' }]) {
    assert.throws(() => makeGjf(water, { ...fresh, ...change }, 'a'));
  }
  assert.throws(() => makeGjf({ atoms: [] }, fresh, 'a'), /坐标|原子/);
  assert.throws(() => makeGjf({ atoms: [{ element: 'O', x: NaN, y: 1, z: 0 }] }, fresh, 'a'), /坐标/);
  assert.throws(() => makeGjf(water, fresh, 'D:\\private\\file'), /路径/);
});

test('a resource edit leaves inline comments and unrecognized directives untouched', () => {
  const extra = raw.replace(' = 4   ', ' = 4  ! cores').replace('=2GB', '=2GB ! memory');
  assert.equal(patchGjf(extra, { cores: 7, memMB: 1000 }),
    extra.replace(' = 4', ' = 7').replace('2GB', '1000MB'));
  const ambiguous = raw.replace(' = 4', ' 4');
  assert.throws(() => patchGjf(ambiguous, { cores: 8 }), /核数/);
});

test('stability draft honors the explicit override and preserves the checkpoint stem and option groups', () => {
  const route = 'Opt = (Tight, MaxStep=10) Freq Stable=Opt SCF=(XQC,Tight) Stable';
  const text = makeStabilityGjf({ ...fresh, route }, 'h2.v2');
  assert.match(text, /^%oldchk=h2\.v2\.chk$/m);
  assert.match(text, /SCF=\(XQC,Tight\) Stable Geom=AllCheck Guess=Read/);
  assert.doesNotMatch(text, /MaxStep|Tight,|Stable=Opt/);
  assert.throws(() => makeStabilityGjf({ ...fresh, route:'Opt=(Tight' }, 'x'), /括号/);
});

test('separate drafts cannot silently lose required supplemental sections', () => {
  for (const change of [{ basis: 'GenECP' }, { route: 'Opt=ModRedundant' },
    { route: 'Guess=(Mix,Read)' }]) {
    assert.throws(() => makeGjf(water, { ...fresh, ...change }, 'a'));
  }
  assert.ok(parseGjf('# HF/STO-3G\n\ntitle\n\n').errors.length);
});

test('keywords in comments do not masquerade as a level of theory or checkpoint geometry', () => {
  const commented = raw.replace('B3LYP/6-31+G(d,p)', '! HF/STO-3G Geom=AllCheck');
  const parsed = parseGjf(commented);
  assert.equal(parsed.allCheck, false);
  assert.equal(parsed.settings.method, undefined);
  assert.throws(() => patchGjf(commented, { basis: 'Gen' }));
  const multiline = raw.replace('B3LYP/6-31+G(d,p)', '! HF/STO-3G\r\n  B3LYP/6-31+G(d,p)');
  assert.equal(patchGjf(multiline, { method: 'HF' }), multiline.replace('B3LYP', 'HF'));
});

test('non-finite numbers in Cartesian rows block export, while a Z matrix remains raw-editable', () => {
  for (const invalid of ['NaN', '-Infinity', 'INF', '1D9999']) {
    const parsed = parseGjf(raw.replace('-.24', invalid));
    assert.equal(parsed.mol, null);
    assert.match(parsed.errors.join(' '), /坐标/);
    assert.ok(parsed.locked.includes('mol'));
  }
  const z = parseGjf('# HF/STO-3G\n\nZ matrix\n\n0 1\nH\nH 1 R\n\nR 0.74\n\n');
  assert.deepEqual(z.errors, []);
  assert.equal(z.geometrySource, 'explicit');
  for (const mode of ['AllCheck', 'Check']) {
    assert.equal(parseGjf('%chk=a.chk\n# HF/STO-3G Geom=' + mode + '\n\n').geometrySource, mode);
  }
});

test('removing an earlier H keeps frozen and mobile flags with the surviving atoms', () => {
  const parsed = parseGjf('# HF/STO-3G\n\ntitle\n\n0 1\nH 0 .96 0 0\n8 -1 0 0 0\nH 0 -.24 .93 0\n\n');
  const child = removeHydrogen(parsed.mol, { o: 'O2', h: 'H1' });
  const draft = makeGjf(child, { ...fresh, multiplicity: 2 }, 'child');
  assert.match(draft, /\nO -1 0\.0 0\.0 0\.0\nH 0 -0\.24 0\.93 0\.0\n\n$/);
  child.atoms[0].freeze = 'bogus';
  assert.throws(() => makeGjf(child, { ...fresh, multiplicity: 2 }, 'child'), /冻结/);
});

test('out-of-range charge or multiplicity can be corrected without producing unsafe project numbers', () => {
  const bad = raw.replace('0   1', '999999999999999999999   0');
  const parsed = parseGjf(bad);
  assert.match(parsed.errors.join(' '), /电荷/);
  assert.equal(parsed.settings.charge, undefined);
  assert.equal(parsed.settings.multiplicity, undefined);
  assert.equal(patchGjf(bad, { charge: 0, multiplicity: 1 }), raw);
});

test('ambiguous slash tokens never consume neighboring keywords on a basis edit', () => {
  for (const level of ['Opt,B3LYP/6-31+G(d,p),Freq', 'B3LYP/6-31+G(d, p)']) {
    const input = raw.replace('B3LYP/6-31+G(d,p)', level);
    for (const key of ['method', 'basis', 'route']) assert.ok(parseGjf(input).locked.includes(key));
    assert.throws(() => patchGjf(input, { basis: 'def2SVP' }), /基组/);
    assert.equal(patchGjf(input, { cores: 5 }), input.replace(' = 4', ' = 5'));
  }
  const stable = makeStabilityGjf({ ...fresh, route: 'Opt,Freq,SCF=(XQC,Tight)' }, 'a');
  assert.match(stable, /SCF=\(XQC,Tight\) Stable=Opt/);
});

test('explicit connectivity takes precedence over nearby atoms and survives hydrogen removal', () => {
  const text = '# HF/STO-3G Geom=Connectivity\n\nfixture\n\n0 1\nO 0 0 0\nH .96 0 0\nH -.24 .93 0\n\n1 3 1.0\n2\n3\n\n';
  const { mol, errors } = parseGjf(text);
  assert.deepEqual(errors, []);
  assert.equal(mol.bondsInferred, false);
  assert.deepEqual(mol.bonds, [{ a: 'O1', b: 'H3', order: 1 }]);
  assert.throws(() => removeHydrogen(mol, { o: 'O1', h: 'H2' }));
  const both = parseGjf(text.replace('1 3 1.0', '1 2 1.0 3 1.0')).mol;
  const child = removeHydrogen(both, { o: 'O1', h: 'H2' });
  const draft = makeGjf(child, { ...fresh, route:'Opt Geom=Connectivity', multiplicity:2 }, 'child');
  assert.match(draft, /\n1 2 1\.0\n2\n\n$/);
  for (const replacement of ['1 4 1.0', '1 3 1.5', '1 3 1.0 3 1.0']) {
    const bad = text.replace('1 3 1.0', replacement);
    const parsed = parseGjf(bad);
    assert.match(parsed.issues.join(' '), /连接表/);
    assert.deepEqual(parsed.mol?.bonds ?? [], []);
    assert.equal(patchGjf(bad, { cores: 2 }), '%nprocshared=2\n' + bad);
  }
});

test('drafts requiring supplemental data keep the original available but cannot silently drop it', () => {
  for (const route of ['SCRF=(SMD,Solvent=Water,Read)', 'SCRF = Read', 'Pop=(NBORead,Full)',
    'Opt=(Tight,ModRedundant)', 'Pseudo=Read', 'GenECP', 'Freq=ReadIsotopes']) {
    const text = raw.replace('Guess=Read', route);
    assert.equal(patchGjf(text, { cores: 2 }), text.replace(' = 4', ' = 2'));
    assert.throws(() => makeGjf(water, { ...fresh, route }, 'a'), /附加/);
    assert.throws(() => makeStabilityGjf({ ...fresh, route }, 'a'), /附加/);
  }
  const route = 'SCRF=(SMD,Solvent=Water) Guess=Read';
  assert.match(makeStabilityGjf({ ...fresh, route }, 'a'), /SCRF=\(SMD,Solvent=Water\)/);
});

test('route tokens keep exact offsets across nested groups and separators', () => {
  const text = ' Opt = (Tight, CalcFC),  Freq   IOp(3/33=1)  TD=(NStates=4,Root=2)';
  const parts = gjf.routeTokens(text);
  assert.deepEqual(parts.map(p => p.text), ['Opt = (Tight, CalcFC)', 'Freq', 'IOp(3/33=1)', 'TD=(NStates=4,Root=2)']);
  for (const { start, end, text: word } of parts) assert.equal(text.slice(start, end), word);
  assert.deepEqual(gjf.routeWords('Opt = (TS, CalcFC)  SCF = XQC'), ['Opt=(TS, CalcFC)', 'SCF=XQC']);
  assert.throws(() => gjf.routeTokens('Opt=(TS'), /括号/);
});

test('semiempirical, force-field and composite methods have no stray slash or basis', () => {
  for (const method of ['PM3', 'UPM6', 'AM1', 'PM7', 'MNDO', 'UFF', 'Dreiding', 'G4', 'G4MP2',
    'CBS-QB3', 'CBS-APNO', 'W1BD', 'W1U', 'W1RO']) {
    const s = { ...fresh, method, basis: '', route: '' };
    assert.equal(gjf.requiresBasis(method), false);
    const raw = makeGjf(water, s, 'water');
    assert.ok(raw.includes('#p ' + method + '\n\n'));
    assert.deepEqual(parseGjf(raw).settings, s);
    assert.throws(() => makeGjf(water, { ...s, basis:'STO-3G' }, 'water'), /基组/);
    assert.throws(() => makeStabilityGjf(s, 'water'), /稳定性/);
  }
  const pm6 = patchGjf(raw, { method: 'PM6', basis: '' });
  assert.equal(pm6, raw.replace('B3LYP/6-31+G(d,p)', 'PM6'));
  assert.equal(patchGjf(pm6, { method:'B3LYP', basis:settings.basis }), raw);
  assert.ok(patchGjf(pm6, { route:'Opt' }).includes('#P PM6 Opt'));
  assert.throws(() => makeGjf(water, { ...fresh, method:'G4', basis:'' }, 'a'), /组合/);
  assert.equal(gjf.isComposite('CBS-QB3'), true);
  assert.equal(gjf.isComposite('PM6'), false);
  assert.throws(() => makeGjf(water, { ...fresh, method:'G4', basis:'', route:'SP' }, 'a'), /组合/);
  assert.throws(() => makeGjf(water, { ...fresh, method:'AMBER', basis:'' }, 'a'), /原子类型/);
});

test('conventional DFT, coupled cluster and post-HF keywords survive round-trip', () => {
  for (const [method, basis, route] of [
    ['M062X','def2TZVP','Opt Freq Integral=UltraFine'],
    ['wB97XD','6-311++G(2df,2p)','TD=(NStates=6,Root=1) SCRF=(SMD,Solvent=Water)'],
    ['PBE1PBE','def2SVP','NMR=GIAO'], ['CCSD(T)','aug-cc-pVTZ','SP'],
    ['ROCCSD(T)','cc-pVDZ','SP'], ['MP2','6-31G**','Opt'], ['B3LYP','def2SVP','IRC=(Forward,CalcFC)']
  ]) {
    const s = { ...fresh, method, basis, route };
    const raw = makeGjf(water, s, 'water');
    assert.equal(gjf.requiresBasis(method), true);
    assert.ok(raw.includes(method + '/' + basis));
    assert.deepEqual(parseGjf(raw).settings, s);
    assert.deepEqual(parseGjf(raw).errors, []);
  }
});

test('non-ground-state and unsuitable protocols never become automatic stability checks', () => {
  for (const overrides of [{method:'CCSD(T)'}, {method:'MP2'}, {route:'TD=(NStates=4)'},
    {route:'NMR=GIAO'}, {route:'IRC=(Forward,CalcFC)'}, {route:'Polar'}, {route:'Force'}, {route:'CIS'}]) {
    assert.throws(() => makeStabilityGjf({ ...fresh, ...overrides }, 'water'), /稳定性/);
  }
  assert.match(makeStabilityGjf({ ...fresh, method:'UM062X' }, 'water'), /UM062X\//);
  assert.match(parseGjf(raw.replace('Guess=Read', 'Stable=Opt TD')).errors.join(' '), /稳定性/);
  assert.equal(gjf.supportsStable('LC-wHPBE'), true);
  assert.equal(gjf.supportsStable('UCCSD(T)'), false);
});

test('raw-mode scaffolds keep coordinates and flag missing supplemental data until appended', () => {
  for (const [change, extra] of [
    [{ basis:'Gen' }, 'O H 0\n6-31G(d)\n****'],
    [{ route:'Opt=ModRedundant' }, 'B 1 2 F'],
    [{ route:'SCRF=(SMD,Read)' }, 'Eps=20.0']
  ]) {
    const text = gjf.draftGjf(water, { ...fresh, ...change }, 'sample');
    assert.match(parseGjf(text).errors.join(' '), /附加/);
    assert.deepEqual(parseGjf(text).mol.atoms, water.atoms);
    const complete = text + extra + '\n\n';
    assert.deepEqual(parseGjf(complete).errors, []);
    assert.ok(patchGjf(complete, { cores: 8 }).endsWith(extra + '\n\n'));
    const fake = text + '--Link1--\n# HF/Gen\n\nTitle\n\n0 1\nH 0 0 0\n\n' + extra;
    assert.match(parseGjf(fake).errors.join(' '), /附加/);
  }
  for (const change of [{ basis:'' }, { method:'' }]) {
    const draft = gjf.draftGjf(water, { ...fresh, ...change }, 'sample');
    assert.deepEqual(parseGjf(draft).mol.atoms, water.atoms);
    assert.match(parseGjf(draft).errors.join(' '), /方法|基组/);
  }
});

test('drafts that need a checkpoint omit only the geometry fields actually read from it', () => {
  for (const route of ['Geom=AllCheck Guess=Read', 'Geom=Check', 'Guess=Read', 'Opt=ReadFC']) {
    const draft = gjf.draftGjf(water, { ...fresh, route }, 'sample');
    assert.match(parseGjf(draft).errors.join(' '), /检查点/);
    assert.equal(draft.includes('\n0 1\n'), !route.includes('AllCheck'));
    assert.equal(draft.includes('\nO 0.0 0.0 0.0\n'), !route.includes('Geom'));
    const completed = '%oldchk=prior.chk\n%chk=new.chk\n' + draft;
    assert.deepEqual(parseGjf(completed).errors, []);
    assert.throws(() => makeGjf(water, { ...fresh, route }, 'sample'), /检查点/);
  }
});

test('obvious conflicts in regular job cards are not exported as standalone inputs', () => {
  for (const route of ['IRC','IRC=RCFC','IRC=(CalcFC,Forward) Opt','Stable=Opt TD','Opt=QST2','Freq=ReadFC']) {
    assert.throws(() => makeGjf(water, { ...fresh, route }, 'sample'));
  }
  assert.match(parseGjf(raw.replace('0   1','0.5   1')).errors.join(' '), /电荷/);
  assert.match(parseGjf(raw.replace('0   1','0   1.5')).errors.join(' '), /多重度/);
  assert.throws(() => makeGjf(water, { ...fresh, method:'RHF', multiplicity:3 }, 'sample'), /多重度/);
});

test('checkpoint requirements describe only the first job and include explicit file inheritance', () => {
  const simple = makeGjf(water, fresh, 'sample');
  assert.equal(parseGjf(simple).needsCheckpoint, false);
  assert.equal(parseGjf(simple + '--Link1--\n%oldchk=base.chk\n# HF/STO-3G Geom=AllCheck\n\n').needsCheckpoint, false);
  assert.equal(parseGjf('%oldchk=base.chk\n' + simple).needsCheckpoint, true);
  for (const mode of ['Geom=AllCheck', 'Geom=Check', 'Guess=(Mix,Read)', 'IRC=RCFC', 'Freq=ReadFC'])
    assert.equal(parseGjf('# HF/STO-3G ' + mode + '\n\n').needsCheckpoint, true);
});

test('a rigid scan, frequency-dependent property and QST cannot silently use a single geometry', () => {
  for (const route of ['Scan','Polar=OptRot CPHF=RdFreq','Opt=QST3']) {
    const s = { ...fresh, route };
    assert.throws(() => makeGjf(water, s, 'a'));
    const draft = gjf.draftGjf(water, s, 'a');
    assert.ok(parseGjf(draft).errors.length);
  }
  const qst = gjf.draftGjf(water, { ...fresh, route:'Opt=QST3' }, 'a');
  const second = 'product\n\n0 1\nO 0 0 0\nH .96 0 0\nH -.24 .93 0\n\n';
  assert.match(parseGjf(qst + second).errors.join(' '), /QST3/);
  assert.deepEqual(parseGjf(qst + second + second.replace('product','guess')).errors, []);
  assert.throws(() => makeStabilityGjf({ ...fresh, route:'Prop=EFG' }, 'a'), /稳定性/);
  assert.throws(() => makeGjf(water, { ...fresh, route:'Opt Freq Stable' }, 'a'), /稳定性/);
});

test('IOp numeric switches are not mistaken for a path, method or basis', () => {
  const route = 'Opt Freq IOp(3/33=1,6/42=6) SCF=Tight';
  const text = makeGjf(water, { ...fresh, route }, 'sample');
  assert.equal(parseGjf(text).settings.route, route);
  assert.equal(patchGjf(text, { basis:'def2SVP' }), text.replace(fresh.basis,'def2SVP'));
  assert.throws(() => makeGjf(water, { ...fresh, route:'IOp(../../bad)' }, 'sample'));
});

test('an explicit drawing can supply connectivity, inferred bonds require confirmation', () => {
  const settings = { ...fresh, route:'Opt Geom=Connectivity' };
  const text = makeGjf(water, settings, 'a');
  assert.deepEqual(parseGjf(text).mol.bonds, water.bonds);
  const inferred = { ...water, bondsInferred:true };
  assert.throws(() => makeGjf(inferred, settings, 'a'), /连接表/);
  const draft = gjf.draftGjf(inferred, settings, 'a');
  assert.match(parseGjf(draft).errors.join(' '), /连接表/);
  assert.deepEqual(parseGjf(draft + '1 2 1.0 3 1.0\n2\n3\n\n').errors, []);
});

test('counterpoise requires explicit fragment assignments and fragment charges', () => {
  const s = { ...fresh, route:'Counterpoise=2' };
  assert.throws(() => makeGjf(water, s, 'sample'), /片段/);
  assert.match(parseGjf(gjf.draftGjf(water, s, 'sample')).errors.join(' '), /片段/);
  const text = '# HF/6-31G Counterpoise=2\n\n2 He\n\n0 1 0 1 0 1\nHe(Fragment=1) 0 0 0\nHe(Fragment=2) 0 0 4\n\n';
  assert.deepEqual(parseGjf(text).errors, []);
  assert.equal(patchGjf(text, { cores: 2 }), '%nprocshared=2\n' + text);
});

test('A.03 requires real Cartesian values even when a coordinate is zero or uses an exponent', () => {
  const moved = structuredClone(water);
  Object.assign(moved.atoms[1], { x: 1, y: -1e-7, z: 2.1e-8 });
  for (const write of [makeGjf, gjf.draftGjf]) {
    const text = write(moved, fresh, 'water');
    assert.match(text, /\nO 0\.0 0\.0 0\.0\nH -1 1\.0 -1\.0E-7 2\.1E-8\n/);
    assert.deepEqual(parseGjf(text).mol.atoms, moved.atoms);
  }
  assert.equal(patchGjf(raw, { mol:moved }), raw.replace('+9.6D-1 0 0', '1.0 -1.0E-7 2.1E-8'));
  assert.equal(patchGjf(raw, { mol:water }), raw);
});

// Synthetic advanced inputs exercise the boundary between the editor and the queue.
const hydrogens = '0 1\nH 0.0 0.0 0.0\nH 0.0 0.0 0.74';
const special = (route, tail = '', body = hydrogens, level = 'HF/STO-3G') =>
  '#p ' + level + ' ' + route + '\n\nfixture\n\n' + body + '\n\n' + (tail && tail + '\n\n');
function checked(text) {
  const result = parseGjf(text);
  assert.deepEqual(result.errors, [], text);
  assert.equal(patchGjf(text, { cores:2 }), '%nprocshared=2\n' + text);
  return result;
}
function blocked(text, reason) {
  assert.match(parseGjf(text).errors.join(' '), reason, text);
  assert.equal(patchGjf(text, {}), text);
}

test('AMBER retains atom types, signed partial charges, freeze flags and explicit connectivity', () => {
  const text = special('Geom=Connectivity', '1 2 1.0 3 1.0\n2\n3',
    '0 1\nO-OW--0.8 -1 0.0 0.0 0.0\nH-HW-0.4 .96 0.0 0.0\nH-HW-0.4 -.24 .93 0.0','AMBER');
  const { mol } = checked(text);
  assert.equal(mol.atoms[0].mmType, 'OW');
  assert.equal(mol.atoms[0].partialCharge, -0.8);
  assert.equal(mol.atoms[0].freeze, -1);
  assert.deepEqual(mol.bonds, water.bonds);
  mol.atoms[1].x = 1;
  assert.equal(patchGjf(text,{ mol }), text.replace('.96','1.0'));
  blocked(text.replace('O-OW--0.8','O'), /原子类型/);
  blocked(text.replace('H-HW-0.4','H-HW-NaN'), /电荷|类型/);
  blocked(text.replace('H-HW-0.4','H-HW-0.25'), /电荷/);
  // Older files may legitimately contain MM atom types without explicit charges.
  checked(text.replace('O-OW--0.8','O-OW').replaceAll('H-HW-0.4','H-HW'));
});

test('Counterpoise keeps each atom fragment and validates assignments and total charge', () => {
  const text = special('Counterpoise=2', '',
    '0 1 0 2 0 2\nH(Fragment=1) -1 0.0 0.0 0.0\nH(Fragment=2) 0.0 0.0 4.0');
  const { settings, mol } = checked(text);
  assert.deepEqual([settings.charge,settings.multiplicity], [0,1]);
  assert.deepEqual(mol.atoms.map(a => a.fragment), [1,2]);
  assert.equal(mol.atoms[0].freeze,-1);
  for (const wrong of ['3','1','0','x']) blocked(text.replace('Fragment=2','Fragment=' + wrong), /片段/);
  blocked(text.replace('0 1 0 2','0 1 1 1'), /片段/);
  blocked(text.replace('0 1 0 2','0 1 0 1'), /片段/);
  blocked(text.replace('0 1 0 2','0 1 0 NaN'), /片段/);
});

test('only a complete rigid Scan Z matrix produces a verified non-Cartesian geometry', () => {
  const z = special('Scan','A1 100.0 6 -5.0','0 1\nH\nO 1 0.96\nH 2 0.96 1 A1');
  const parsed = checked(z);
  assert.equal(parsed.validScan,true);
  assert.equal(parsed.mol,null);
  assert.ok(parsed.locked.includes('mol'));
  assert.equal(checked(special('Scan','R1 0.74 4 .01','0 1\nH\nH 1 R1')).validScan,true);
  for (const invalid of [z.replace('O 1','O 2'), z.replace('1 A1','2 A1'), z.replace('A1 100','R2 100'),
    z.replace('6 -5.0','0 1'),z.replace('6 -5.0','6 0'),z.replace('6 -5.0','6 20'),z.replace('A1 100.0 6 -5.0','')]) {
    blocked(invalid, /扫描|矩阵|Scan/);
    assert.ok(!parseGjf(invalid).validScan);
  }
});

test('QST checks complete additional molecular blocks and element order, not integer lines', () => {
  const extra = 'product\n\n' + hydrogens + '\n\nTS\n\n' + hydrogens;
  checked(special('Opt=QST3', extra));
  for (const tail of ['0 1\n0 1',extra.replace('TS\n\n0 1','TS\n\n-1 2'),
    extra.replace('H 0.0','O 0.0'),extra.replace('0.74','Infinity'),extra.slice(0,-14)]) {
    blocked(special('Opt=QST3',tail),/QST3/);
  }
  const mod = 'B 1 2 F';
  checked(special('Opt=(QST2,ModRedundant)',mod + '\n\nproduct\n\n' + hydrogens + '\n\n' + mod));
  blocked(special('Opt=(QST2,ModRedundant)',mod + '\n\nproduct\n\n' + hydrogens),/ModRedundant|约束/);
});

test('ModRedundant recognizes atom references, counts and signed increments', () => {
  checked(special('Opt=ModRedundant','B 1 2 S 10 -0.01'));
  checked(special('Opt=ModRedundant','1 2 F'));
  for (const tail of ['B 1 3 F','B 1 1 F','B 1 2 S 0 0.1','B 1 2 S 10 0','A 1 2 F','B 1 2 S',
    'B 1 2 nonsense','not-a-constraint','1 99 F']) {
    blocked(special('Opt=ModRedundant',tail), /约束|扫描|ModRedundant/);
  }
});

test('Gen and ECP are separate sections with center assignments and termination checks', () => {
  const basis = '1 0\nSTO-3G\n****\n2 0\nSTO-3G\n****';
  const ecp = '\n\n1 0\nSDD';
  checked(special('SP',basis + ecp,hydrogens,'HF/GenECP'));
  checked(special('Pseudo=Read',basis + ecp,hydrogens,'HF/Gen'));
  checked(special('SP','@custom.gbs',hydrogens,'HF/Gen'));
  for (const bad of [basis,basis.replace('2 0','3 0') + ecp, basis.slice(0,-4) + ecp,
    basis + '\n\n3 0\nSDD',basis + '\n\nH 0']) {
    blocked(special('SP',bad,hydrogens,'HF/GenECP'),/基组|赝势|ECP/);
  }
});

test('readback distinguishes masses, incoming light, solvent and NBO input', () => {
  const iso = '298.15 1.0 1.0\n1\n2.01410178';
  checked(special('Freq=(Raman,ReadIsotopes)',iso));
  checked(special('Polar CPHF=(RdFreq,NoStatic)','589.3nm 0.0 10000.0cm'));
  checked(special('Freq=ROA', '532nm'));
  checked(special('Pop=(Full,NBORead)',' $NBO BNDIDX DIPOLE $END'));
  checked(special('SCRF=(IEFPCM,Solvent=Generic,Read)','Eps=3.0\nEpsInf=2.0'));
  for (const value of ['298 1\n1', '298 1\n1\n-1', '0 1 1\n1\n2']) {
    blocked(special('Freq=ReadIsotopes',value),/质量|同位素|温度/);
  }
  for (const value of ['111abc','0nm','-0.5','NaN']) blocked(special('Polar CPHF=RdFreq',value),/频率|波长/);
  for (const value of ['x','$NBO BNDIDX']) blocked(special('Pop=NBORead',value),/NBO/);
  blocked(special('SCRF=(SMD,Solvent=Generic,Read)','Eps=1.0'),/溶剂|SMD/);
  blocked(special('SCRF=(PCM,Read) Pop=NBORead','Eps=2.0'),/NBO/);
  blocked(special('SCRF=(SMD,Read)','Eps=-2.0'),/介电|溶剂|Eps/);
  blocked(special('SCRF=(SMD,Solvent=Generic,Read)','Eps=1.0\nEpsInf=1.0\nHbondAcidity=1\nHbondBasicity=1\nCarbonAromaticity=2\nElectronegativeHalogenicity=1\nSurfaceTensionAtInterface=1'),/溶剂/);
  blocked(special('Freq=ReadIsotopes','298.15 1.0\n1\n1\n1','0 1\nO 0 0 0\nH 1 0 0\nH 0 1 0'),/质量/);
});

test('additional method names resolve without suppressing the basis for active-space methods', () => {
  for (const name of ['BPW91','VSXC','HCTH','HCTH93','tHCTH']) assert.ok(gjf.supportsStable(name));
  for (const name of ['PM3MM','PM7MOPAC','G2MP2','G3MP2','G3MP2B3','CBS-4M','ROCBS-QB3'])
    assert.equal(gjf.requiresBasis(name),false);
  assert.equal(checked(special('SP','',hydrogens,'CASSCF(2,2)/STO-3G')).settings.method,'CASSCF(2,2)');
});

// Synthetic ethane, split on the sole C–C bond. The high-level model is CH4.
const layerMethod = 'ONIOM(B3LYP/6-31G(d):PM6)';
const layerRoute = 'Opt Freq Geom=Connectivity SCF=(Tight,XQC,MaxCycle=128) Int=UltraFine';
const layerText = special(layerRoute, '1 2 1.0 3 1.0 4 1.0 5 1.0\n2 6 1.0 7 1.0 8 1.0\n3\n4\n5\n6\n7\n8', [
  '0 1 0 1 0 1','C -1 0.0 0.0 0.0 H','C 0 1.5 0.0 0.0 L H 1',
  'H 0 -0.3 1.0 0.0 H','H 0 -0.3 -0.5 0.9 H','H 0 -0.3 -0.5 -0.9 H',
  'H 0 1.8 -1.0 0.0 L','H 0 1.8 0.5 0.9 L','H 0 1.8 0.5 -0.9 L'
].join('\n'), layerMethod);

test('controlled ONIOM retains the three charge pairs, layers, row link and coordinate offsets', () => {
  const parsed = checked(layerText);
  assert.equal(parsed.settings.method,layerMethod);
  assert.equal(parsed.settings.basis,'');
  assert.equal(parsed.settings.route,layerRoute);
  assert.deepEqual([parsed.settings.charge,parsed.settings.multiplicity,parsed.modelCharge,parsed.modelMultiplicity],[0,1,0,1]);
  assert.equal(parsed.mol.atoms[0].layer,'H');
  assert.equal(parsed.mol.atoms[1].linkedTo,1);
  assert.equal(parsed.mol.atoms[1].layer,'L');
  const s = { ...fresh, ...parsed.settings, modelCharge:0, modelMultiplicity:1 };
  const header = gjf.draftHeader(s,'fixture');
  assert.ok(header.endsWith('#p ' + layerMethod + ' ' + layerRoute + '\n\n'));
  assert.ok(!header.includes('\nfixture\n'));
  assert.ok(gjf.draftGjf(parsed.mol,s,'fixture').endsWith(layerText));
  assert.ok(makeGjf(parsed.mol,s,'fixture').endsWith(layerText));
  assert.throws(() => makeGjf(water,s,'fixture'),/分层|ONIOM/);
  const next = structuredClone(parsed.mol);
  next.atoms[1].x = 1.51;
  assert.equal(patchGjf(layerText,{mol:next}),layerText.replace('1.5','1.51'));
  assert.equal(patchGjf(layerText,{method:'ONIOM(HF/6-31G(d,p):AM1)'}),layerText.replace(layerMethod,'ONIOM(HF/6-31G(d,p):AM1)'));
});

test('ONIOM method exceptions are finite, never a general slash or colon allowance', () => {
  assert.ok(gjf.isOniom('oniom(mp2/def2svp:pm3)'));
  assert.equal(gjf.requiresBasis(layerMethod),false);
  for (const method of ['ONIOM(HF/Gen:PM6)','ONIOM(HF/6-31G:UFF)','ONIOM(HF/../private:PM3)',
    'ONIOM(HF/6-31G:PM6)\\job','ONIOM(HF/6-31G:PM6)\n%chk=other','ONIOM(HF/6-31G:PM6) Opt']) {
    assert.equal(gjf.isOniom(method),false);
    assert.throws(() => gjf.draftGjf(water,{...fresh,method,basis:'',route:layerRoute},'fixture'));
    assert.throws(() => patchGjf(layerText,{method}));
  }
  assert.throws(() => patchGjf(layerText,{method:'HF',basis:'6-31G'}),/ONIOM/);
  for (const method of ['ONIOM','ONIOM(HF)']) {
    assert.throws(() => gjf.draftHeader({...fresh,method},'fixture'), /ONIOM/);
    blocked(layerText.replace(layerMethod,method + '/STO-3G'),/ONIOM/);
  }
  assert.throws(() => makeStabilityGjf({...fresh,method:layerMethod,basis:'',route:layerRoute},'fixture'),/稳定性/);
});

test('ONIOM rejects inconsistent model charges, layer markers, unsupported cuts and missing connectivity', () => {
  for (const text of [
    layerText.replace('0 1 0 1 0 1','0 1 0 1'),layerText.replace('0 1 0 1 0 1','0 1 0 1 0 2'),
    layerText.replace('0 1 0 1 0 1','0 1 0 2 0 2'),layerText.replace('L H 1','L'),
    layerText.replace('L H 1','L H 3'),layerText.replace('L H 1','M H 1'),layerText.replace('L H 1','L H 8'),
    layerText.replace('1 2 1.0','1 2 2.0'),layerText.replace('Geom=Connectivity',''),
    layerText.replace('C -1','N -1'),layerText.replace('Opt Freq','Stable=Opt'),
    layerText.replace('Opt Freq','Opt=TS'),layerText.replace('0.9 H','0.9 L H 1')
  ]) blocked(text,/ONIOM|分层/);
});
