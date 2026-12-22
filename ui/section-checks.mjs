import { ELEMENTS } from './molecule.mjs';

function numeric(text) {
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[ED][+-]?\d+)?$/i.test(text)) return NaN;
  const value = Number(text.replace(/D/i,'E'));
  return Number.isFinite(value) ? value : NaN;
}

function splitBlocks(lines) {
  const blocks = [];
  let block;
  for (const line of lines) {
    if (!line.text.trim()) block = undefined;
    const text = line.text.replace(/!.*/, '').trim();
    if (!text) continue;
    if (!block) {
      block = [];
      blocks.push(block);
    }
    block.push(text);
  }
  return blocks;
}

const isCount = token => /^\d+$/.test(token) && Number.isSafeInteger(+token) && +token > 0;
const symbol = text => ELEMENTS.find(e => e.toLowerCase() === text.toLowerCase());

export function checkOniomRoute(words) {
  const keys = new Set();
  for (const word of words) {
    const token = word.toLowerCase().replace(/\s+/g,'');
    let key;
    if (/^(?:sp|opt|freq)$/.test(token)) key = token;
    else if (/^nosymm(?:etry)?$/.test(token)) key = 'nosymm';
    else if (token === 'geom=connectivity') key = 'geom';
    else {
      const match = token.match(/^(scf|int|integral)=(?:\(([^()]+)\)|([^()]+))$/);
      const value = match?.[2] || match?.[3];
      if (match?.[1] === 'scf' && value.split(',').every(v =>
        /^(?:tight|qc|xqc)$/.test(v) || (/^maxcycle=\d+$/.test(v) && +v.slice(9) > 0 && +v.slice(9) <= 4294967295)))
        key = 'scf';
      if (/^(?:int|integral)$/.test(match?.[1]) && /^(?:grid=)?(?:finegrid|ultrafine|superfinegrid)$/.test(value))
        key = 'int';
    }
    if (!key || keys.has(key)) throw new Error('ONIOM 关键词重复或未支持，请核对任务及 SCF、积分设置。');
    keys.add(key);
  }
  if (!keys.has('geom') || keys.has('sp') === (keys.has('opt') || keys.has('freq')))
    throw new Error('ONIOM 需选择 SP、Opt、Freq 或 Opt Freq 并指定 Geom=Connectivity。');
}

// Each capped low-layer carbon must identify the actual high-layer endpoint.
// The model electron count includes the added hydrogen for each such cut.
export function checkLayers(mol, modelCharge, modelMultiplicity, spinIssue) {
  if (!Number.isSafeInteger(modelCharge) || !Number.isSafeInteger(modelMultiplicity) || modelMultiplicity < 1)
    throw new Error('ONIOM 请填写模型电荷及正整数多重度。');
  if (mol.bondsInferred || mol.connectivityUnresolved || !Array.isArray(mol.bonds))
    throw new Error('ONIOM 需要完整的显式连接表。');
  const model = mol.atoms.filter(a => a.layer === 'H');
  if (!model.length || model.length === mol.atoms.length)
    throw new Error('ONIOM 高层与低层都需要原子。');
  const index = new Map(mol.atoms.map((a,i) => [a.id,i]));
  const links = new Map();
  for (const bond of mol.bonds) {
    const a = mol.atoms[index.get(bond.a)], b = mol.atoms[index.get(bond.b)];
    if (a.layer === b.layer) continue;
    const [low, high] = a.layer === 'L' ? [a,b] : [b,a];
    if (bond.order !== 1 || low.element !== 'C' || high.element !== 'C' || links.has(low.id))
      throw new Error('ONIOM 仅允许跨层 C–C 单键，每个低层边界原子只能连接一个高层原子。');
    links.set(low.id,index.get(high.id) + 1);
    model.push({element:'H'});
  }
  for (const atom of mol.atoms) {
    if (!/^(?:H|C|N|O|F|Si|P|S|Cl|Br)$/.test(atom.element) || !['H','L'].includes(atom.layer))
      throw new Error('ONIOM 需要受支持的元素和 H 或 L 层标记。');
    if (atom.linkedTo !== links.get(atom.id))
      throw new Error('ONIOM 连接氢标记与实际跨层键不符，请核对 ' + atom.id + '。');
  }
  const issue = spinIssue(model,{charge:modelCharge,multiplicity:modelMultiplicity});
  if (issue) throw new Error('ONIOM 模型含连接氢，' + issue);
}

// Recognize a Scan only after matching each Z-matrix reference and variable.
export function checkScan(lines, result, spinIssue) {
  const { errors, settings } = result;
  const [matrix = [], ...definitions] = splitBlocks(lines);
  const atoms = [], variables = new Map();
  const fail = message => errors.push('刚性扫描 Z 矩阵' + message);
  const inRange = (kind, value) => Number.isFinite(value) &&
    (kind === 0 ? value > 0 : kind === 1 ? value > 0 && value < 180 : true);
  for (const [i, row] of matrix.entries()) {
    const [label, ...fields] = row.split(/[\s,]+/);
    const element = /^\d+$/.test(label) ? ELEMENTS[+label] : symbol(label);
    if (!element || fields.length !== Math.min(i, 3) * 2)
      return fail('第 ' + (i+1) + ' 行的元素或参考坐标数不正确。');
    atoms.push({ element });
    const used = new Set();
    for (let j = 0; j < fields.length; j += 2) {
      const ref = Number(fields[j]), value = fields[j+1];
      if (!isCount(fields[j]) || ref > i || used.has(ref)) return fail('包含重复或越界的原子引用。');
      used.add(ref);
      if (/^[a-z]\w*$/i.test(value)) {
        const key = value.toLowerCase();
        if (!variables.has(key)) variables.set(key, new Set());
        variables.get(key).add(j/2);
      } else if (!inRange(j/2, numeric(value))) return fail('包含无效的键长、角度或二面角。');
    }
  }
  let scans = 0;
  for (const line of definitions.flat()) {
    if (/^(variables|constants):?$/i.test(line)) continue;
    const [name, value, ...args] = line.split(/[\s,=]+/);
    const kinds = variables.get(name.toLowerCase());
    if (!kinds || ![0,2].includes(args.length)) return fail('的变量定义与坐标不匹配。');
    let delta = 0;
    if (args.length) {
      if (!isCount(args[0]) || !numeric(args[1])) return fail('需要正整数步数及非零步长。');
      delta = +args[0] * numeric(args[1]);
      scans++;
    }
    const initial = numeric(value);
    for (const kind of kinds) {
      if (!inRange(kind,initial) || !inRange(kind,initial + delta)) return fail('的变量起点或终点超出范围。');
    }
    variables.delete(name.toLowerCase());
  }
  if (!scans || variables.size) return fail('缺少变量、步数或步长。');
  const issue = spinIssue(atoms, settings);
  if (issue) errors.push(issue);
  result.validScan = !errors.length;
}

export function checkSections(lines, metadata, readAtom) {
  const { result, words, supplemental } = metadata;
  const { settings, mol, errors, issues } = result;
  const blocks = splitBlocks(lines);
  if (!blocks.length) {
    errors.push(supplemental + ' 缺少附加输入段。');
    return;
  }
  if (blocks.some(block => block.some(line => line.startsWith('@')))) {
    issues.push('附加输入含外部引用，请核对完整内容与顺序。');
    return;
  }
  let index = 0;
  const take = name => {
    const block = blocks[index++];
    if (!block) errors.push(name + ' 缺少附加输入段。');
    return block || [];
  };
  const has = pattern => words.some(w => pattern.test(w));
  const qst = settings.route.match(/\bQST([23])\b/i)?.[1];
  const mod = has(/\bModRedundant\b/i);
  const atoms = mol?.atoms;
  if (mod) checkConstraints(take('ModRedundant'), atoms?.length, errors);
  for (let i = 2; i <= Number(qst); i++) {
    const label = 'QST' + qst + ' 第 ' + i + ' 组';
    take(label + '标题');
    const [pair, ...rows] = take(label + '结构');
    if (!pair) return;
    const values = pair.split(/\s+/);
    if (values.length !== 2 || +values[0] !== settings.charge || +values[1] !== settings.multiplicity)
      errors.push(label + '电荷与多重度必须和第一组一致。');
    if (!atoms || atoms.length !== rows.length || rows.some((row,n) => readAtom(row,n)?.element !== atoms[n].element))
      errors.push(label + '坐标无效，或原子数和元素顺序与第一组不一致。');
    if (metadata.connectivity) take(label + '连接表');
    if (mod) checkConstraints(take(label + ' ModRedundant'), atoms?.length, errors);
  }
  if (has(/\bReadIsotopes\b/i)) checkIsotopes(take('ReadIsotopes'), atoms, errors);
  if (has(/\b(?:RdFreq|ROA)\b/i)) checkLight(take('CPHF=RdFreq'), errors);
  if (/^Gen(ECP)?$/i.test(settings.basis)) checkBasis(take('Gen 基组'), atoms, errors);
  if (/^GenECP$/i.test(settings.basis) || has(/^pseudo\b.*\b(?:read|cards)\b/i))
    checkEcp(take('ECP 赝势'), atoms, errors);
  const scrf = words.find(w => /^scrf\b.*\bread\b/i.test(w));
  if (scrf) checkSolvent(take('SCRF=Read'), scrf, errors);
  if (has(/\bNBO(?:6|7)?Read\b/i)) {
    const block = take('NBORead').join(' ');
    if (!/^\$NBO\b.*\$END\b/i.test(block)) errors.push('NBORead 请补齐 $NBO 与 $END。');
  }
  if (index < blocks.length) issues.push('另有未识别的附加输入段，请核对原文及顺序。');
}

function checkConstraints(lines, count, errors) {
  for (const line of lines) {
    const tokens = line.split(/[\s,]+/);
    const kind = tokens[0].toUpperCase();
    // The coordinate type may be omitted. Other legacy forms (e.g. L for
    // linear bends) are kept in the source rather than treated as B/A/D.
    if (kind === 'L' || kind === 'O' || kind === 'Y' || kind === 'Z') continue;
    const arity = { X:1, B:2, A:3, D:4 }[kind];
    if (arity) tokens.shift();
    const refs = [];
    while (refs.length < (arity || 4) && /^(?:\*|\d+)$/.test(tokens[0])) refs.push(tokens.shift());
    const [action, ...args] = tokens;
    const numbers = refs.filter(x => x !== '*');
    if (!refs.length || (arity && refs.length !== arity) || numbers.some(x => !isCount(x) || +x > count) ||
        new Set(numbers.map(Number)).size !== numbers.length)
      errors.push('ModRedundant 约束的原子编号缺失、重复或超出范围。');
    if (action && !/^[AFBKRSDH]$/i.test(action) && !Number.isFinite(numeric(action)))
      errors.push('ModRedundant 约束动作无法识别。');
    if (action?.toUpperCase() === 'S' && (args.length !== 2 || !isCount(args[0]) || !numeric(args[1])))
      errors.push('ModRedundant 扫描需要正整数步数及非零步长。');
  }
}

function checkIsotopes([head, ...masses], atoms, errors) {
  if (!head) return;
  const conditions = head.split(/[\s,]+/);
  if (conditions.length < 2 || conditions.length > 3 || conditions.some(x => !(numeric(x) > 0)))
    errors.push('同位素输入需要有效的温度、压力及可选的缩放系数。');
  if ((atoms && masses.length !== atoms.length) || !masses.length ||
      masses.some((x,i) => !(numeric(x) > 0) || numeric(x) < ELEMENTS.indexOf(atoms?.[i]?.element) - 0.5))
    errors.push('请核对同位素质量及原子顺序，每个原子需填写一行有效质量。');
}

function checkLight(lines, errors) {
  for (const value of lines.join(' ').split(/[\s,]+/)) {
    const unit = value.match(/(?:nm|cm|au)$/i)?.[0];
    const n = numeric(unit ? value.slice(0,-unit.length) : value);
    if (!(n >= 0) || (/^nm$/i.test(unit) && n === 0))
      errors.push('请核对入射光频率或波长及单位。');
  }
}

function checkSolvent(lines, scrf, errors) {
  const fields = new Map();
  for (const line of lines) {
    for (const match of line.matchAll(/\b([a-z]+)\s*=\s*([^\s,]+)/gi))
      fields.set(match[1].toLowerCase(), numeric(match[2]));
  }
  const keys = ['eps','epsinf'];
  if (/\bSMD\b/i.test(scrf)) keys.push('hbondacidity','hbondbasicity','surfacetensionatinterface',
    'carbonaromaticity','electronegativehalogenicity');
  const generic = /\bsolvent\s*=\s*generic\b/i.test(scrf);
  for (const key of keys) {
    if (!generic && !fields.has(key)) continue;
    if (!(fields.get(key) >= 0) || (key.startsWith('eps') && fields.get(key) < 1))
      errors.push('溶剂附加段缺少有效的 ' + key + ' 数值。');
  }
  if ((fields.get('carbonaromaticity') || 0) + (fields.get('electronegativehalogenicity') || 0) > 1)
    errors.push('溶剂附加段的芳香碳和卤素比例之和不能超过 1。');
}

function centers(line, atoms, errors) {
  const fields = line.split(/[\s,]+/);
  if (fields.pop() !== '0' || !fields.length) {
    errors.push('基组或赝势中心列表须以 0 结束。');
    return [];
  }
  const selected = new Set();
  for (const id of fields) {
    const label = id.replace(/^-/,'');
    const element = symbol(label);
    if (element) {
      atoms?.forEach((a,i) => { if (a.element === element) selected.add(i); });
      if (atoms && !id.startsWith('-') && !atoms.some(a => a.element === element))
        errors.push('基组或赝势指定的元素不在结构中。');
    } else if (isCount(label) && (!atoms || +label <= atoms.length)) selected.add(+label - 1);
    else errors.push('基组或赝势中心编号无效。');
  }
  return selected;
}

function checkBasis(lines, atoms, errors) {
  const covered = new Set();
  for (let i = 0; i < lines.length; ) {
    for (const index of centers(lines[i++], atoms, errors)) covered.add(index);
    const start = i;
    while (i < lines.length && !/^(?:\*{4}|\+{4})$/.test(lines[i])) i++;
    if (start === i || i === lines.length) errors.push('每组基组需要名称或参数，并以 **** 结束。');
    i++;
  }
  if (atoms && covered.size !== atoms.length) errors.push('Gen 基组未覆盖每个原子。');
}

function checkEcp(lines, atoms, errors) {
  for (let i = 0; i < lines.length; i += 2) {
    centers(lines[i], atoms, errors);
    if (!lines[i+1]) errors.push('ECP 赝势需要名称或参数。');
    // Custom potentials have a name, angular momentum and core electron count,
    // followed by shells rather than the short library-name form.
    else if (/\s/.test(lines[i+1])) return;
  }
}
