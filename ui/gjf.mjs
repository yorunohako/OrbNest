import { ELEMENTS, inferBonds, validateMol } from './molecule.mjs';
import { checkSections, checkScan, checkOniomRoute, checkLayers } from './section-checks.mjs';

const axes = ['x', 'y', 'z'];
const fields = { cores: '核数', memMB: '内存', charge: '电荷', multiplicity: '多重度',
  method: '方法', basis: '基组', route: '关键词', mol: '原子坐标' };
const positive = n => Number.isSafeInteger(n) && n > 0;
// Commas can delimit route keywords. Only recognize them inside a complete group.
const orbital = /^[a-z0-9][a-z0-9+*.'_-]*(?:\([a-z0-9+*.,'_-]+\)[a-z0-9+*.'_-]*)*$/i;
const path = /[\\/:@]/;
const linesBreak = /[\r\n\0]/;
const readsGuess = /\bguess\s*=?\s*(?:\([^)]*\bread\b|read\b)/i;
const readsCheckpoint = route => readsGuess.test(route) ||
  /\b(?:ReadFC|RCFC|ReadCartesianFC|Restart|ChkBasis|ChkBasisSet|TCheck)\b/i.test(route);
const connectivity = /\bgeom(?:etry)?\s*=?\s*(?:\([^)]*\bconnectivity\b|connectivity\b)/i;
const linkKeys = new Map([['nprocshared','cores'], ['nproc','cores'], ['mem','memMB'],
  ['chk','chk'], ['oldchk','oldchk']]);
const number = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[ED][+-]?\d+)?$/i;
const basisFree = /^(?:[RU]?(?:AM1|PM3(?:MM)?|PM6|PM7(?:MOPAC)?|PDDG|MNDO|MINDO3|CNDO|INDO|ZINDO)|UFF|DREIDING|AMBER|DFTBA?)$/i;

export const ONIOM_HIGH = Object.freeze(['HF','B3LYP','PBE1PBE','MP2']);
export const ONIOM_BASES = Object.freeze(['STO-3G','3-21G','6-31G','6-31G(d)','6-31G(d,p)','6-31+G(d)','def2SVP']);
export const ONIOM_LOW = Object.freeze(['AM1','PM3','PM6']);
const oniomMethods = new Set(ONIOM_HIGH.flatMap(high =>
  ONIOM_BASES.flatMap(basis => ONIOM_LOW.map(low => ('ONIOM(' + high + '/' + basis + ':' + low + ')').toUpperCase()))));

export function isOniom(method) {
  return typeof method === 'string' && /^[\x21-\x7e]+$/.test(method) && oniomMethods.has(method.toUpperCase());
}

export function isComposite(method) {
  return /^(?:G[1-4]|G[234]MP2|G3(?:MP2)?B3|(?:RO)?CBS-QB3|CBS-(?:4M|APNO)|W1(?:BD|U|RO))$/i.test(method);
}

export function requiresBasis(method) {
  return !isComposite(method) && !basisFree.test(method) && !isOniom(method);
}

export function supportsStable(method) {
  return /^(?:RO|R|U)?(?:HF|B3LYP|B3PW91|BLYP|BP86|BPW91|VSXC|HCTH(?:93)?|tHCTH|PBE1PBE|PBEPBE|B3P86|CAM-B3LYP|LC-wHPBE|wB97(?:X|XD)?|M05(?:2X)?|M06(?:2X|L|HF)?|M08(?:HX|SO)|M11L?|MN15L?|TPSSTPSS|TPSSh|SVWN5?|HSEH1PBE|BHandH(?:LYP)?|B97D3?|APFD?|BMK|PBEh1PBE|X3LYP|O3LYP|B1B95|B98|B971|B972|MN12SX|N12SX|PW6B95|SOGGA11X)$/i.test(method);
}

function levelText({ method, basis }) {
  validate('method', method);
  if (requiresBasis(method)) {
    validate('basis', basis);
    return method + '/' + basis;
  }
  if (basis) throw new Error(method + ' 不需要单独的基组，请清空基组。');
  return method;
}

export function spinIssue(atoms, { charge, multiplicity }) {
  const electrons = atoms.reduce((n, a) => n + ELEMENTS.indexOf(a.element), -charge);
  if (electrons < multiplicity - 1 || (electrons - multiplicity + 1) % 2 !== 0)
    return '请核对电荷与多重度，当前电子数为 ' + electrons + '。';
}

// Preserve offsets so edits leave all other bytes, including mixed line endings, alone.
function tokens(str, base) {
  return [...str.matchAll(/\S+/g)].map(m => ({ start: base + m.index, text: m[0] }));
}

function readAtom(parts, index, errors, { fragments, amber, oniom } = {}) {
  const attributes = {};
  if (oniom) {
    if (![6,8].includes(parts.length) || !/^[HL]$/i.test(parts[5].text)) return;
    attributes.layer = parts[5].text.toUpperCase();
    if (parts.length === 8) {
      if (attributes.layer !== 'L' || !/^H$/i.test(parts[6].text) || !/^\d+$/.test(parts[7].text)) return;
      attributes.linkedTo = Number(parts[7].text);
    }
    parts = parts.slice(0,5);
  }
  if (parts.length !== 4 && !(parts.length === 5 && /^(?:0|-1)$/.test(parts[1].text))) return;
  let label = parts[0].text;
  if (fragments) {
    const match = label.match(/^([A-Za-z]{1,2}|\d+)\(fragment=(\d+)\)$/i);
    if (!match || +match[2] < 1 || +match[2] > fragments) return;
    label = match[1];
    attributes.fragment = +match[2];
  } else if (amber) {
    const match = label.match(/^([A-Za-z]{1,2}|\d+)-([A-Za-z0-9*]+)(?:-(.+))?$/);
    if (!match) return;
    label = match[1];
    attributes.mmType = match[2];
    if (match[3] !== undefined) {
      const charge = Number(match[3].replace(/D/i,'E'));
      if (!number.test(match[3]) || !Number.isFinite(charge)) return;
      attributes.partialCharge = charge;
    }
  }
  const element = /^\d+$/.test(label) ? ELEMENTS[Number(label)] :
    ELEMENTS.find(el => el.toLowerCase() === label.toLowerCase());
  if (!element) return;
  const coords = [];
  for (const { text } of parts.slice(-3)) {
    if (!number.test(text) && !/^[+-]?(?:nan|inf(?:inity)?)$/i.test(text)) return;
    const value = Number(text.replace(/D/i, 'E'));
    if (!Number.isFinite(value)) {
      errors.push('第 ' + (index + 1) + ' 个原子坐标必须为有限数值。');
      return;
    }
    coords.push(value);
  }
  const [x, y, z] = coords;
  const atom = { id: element + (index + 1), element, x, y, z, ...attributes };
  if (parts.length === 5) atom.freeze = Number(parts[1].text);
  return atom;
}

function checkFragments(atoms, pair, count, errors) {
  const groups = Array.from({ length:count }, () => []);
  for (const atom of atoms) groups[atom.fragment - 1].push(atom);
  let sum = 0;
  for (const [i, group] of groups.entries()) {
    const charge = Number(pair[2*i+2].text), multiplicity = Number(pair[2*i+3].text);
    sum += charge;
    if (!group.length) errors.push('片段 ' + (i + 1) + ' 没有指定原子。');
    else if (!Number.isSafeInteger(charge) || !positive(multiplicity) || spinIssue(group, { charge, multiplicity }))
      errors.push('片段 ' + (i + 1) + ' 的电荷、多重度与电子数不匹配。');
  }
  if (sum !== Number(pair[0].text)) errors.push('片段电荷之和与总电荷不匹配。');
}

function geometry(route) {
  const geom = route.match(/\bgeom(?:etry)?\s*=?\s*(\([^)]*\)|\w+)/i)?.[1] || '';
  if (/\ballcheck\b/i.test(geom)) return 'AllCheck';
  if (/\bcheck(?:point)?\b/i.test(geom)) return 'Check';
  if (/\bunits\s*=?\s*\(?\s*(?:au|bohr)/i.test(route)) return 'Bohr';
  return 'explicit';
}

// A partial or unsupported explicit table must never be replaced with inferred bonds.
function readConnectivity(lines, atoms) {
  if (lines.length !== atoms.length) return;
  const bonds = [];
  for (const [index, line] of lines.entries()) {
    const row = line.text.trim().split(/\s+/);
    if (row[0] !== String(index + 1) || row.length % 2 !== 1) return;
    const seen = new Set();
    for (let j = 1; j < row.length; j += 2) {
      const n = Number(row[j]), order = Number(row[j + 1]);
      if (!/^\d+$/.test(row[j]) || n <= index + 1 || n > atoms.length || seen.has(n) ||
          !/^[123](?:\.0*)?$/.test(row[j + 1])) return;
      seen.add(n);
      bonds.push({ a: atoms[index].id, b: atoms[n - 1].id, order });
    }
  }
  return bonds;
}

function inspect(text) {
  const settings = {}, issues = [], errors = [], locked = [], spans = {}, rows = [];
  const result = { settings, issues, errors, locked, mol: null, allCheck: false, needsCheckpoint: false };
  const fail = msg => errors.push(msg);
  const lock = (...keys) => locked.push(...keys);
  const start = text.startsWith('\uFEFF') ? 1 : 0;
  const first = text.slice(start).split(/^[ \t]*--link1--[ \t]*$/im, 1)[0];
  if (first.length + start < text.length) issues.push('含 Link1，表单只处理第一步，后续步骤保留原文。');
  const lines = [...first.matchAll(/([^\r\n]*)(?:\r\n|\n|\r|$)/g)]
    .map(m => ({ text: m[1], start: m.index + start }));
  const blank = i => !lines[i]?.text.trim();
  const head = lines.findIndex(l => /^\s*#/.test(l.text));
  const metadata = { result, spans, rows, start };
  if (head < 0) {
    fail('没有找到以 # 开头的计算关键词。');
    lock(...Object.keys(fields));
    return metadata;
  }

  readHeaders(lines.slice(0, head), metadata);
  let i = head + 1;
  while (!blank(i)) i++;
  const offset = lines[head].start + lines[head].text.match(/^\s*#(?:[pnt]\b)?\s*/i)[0].length;
  const str = text.slice(offset, lines[i-1].start + lines[i-1].text.length).trimEnd();
  const source = readRoute(str, offset, metadata);
  function checkTail(index) {
    if (metadata.supplemental) checkSections(lines.slice(index), metadata, (line, n) =>
      readAtom(tokens(line, 0), n, errors));
  }
  if (result.allCheck) {
    checkTail(i);
    lock('charge', 'multiplicity', 'mol');
    return metadata;
  }

  // Skip the title block, preserving every separator in the source.
  while (i < lines.length && blank(i)) i++;
  while (!blank(i)) i++;
  while (i < lines.length && blank(i)) i++;
  const pair = lines[i] && tokens(lines[i].text, lines[i].start);
  if (metadata.oniom) {
    if (pair?.length !== 6 || !pair.every(p => /^[+-]?\d+$/.test(p.text)) ||
        +pair[2].text !== +pair[4].text || +pair[3].text !== +pair[5].text) {
      fail('ONIOM 需要三组电荷与多重度，后两组模型参数须相同。');
      lock('charge','multiplicity','mol');
      return metadata;
    }
    result.modelCharge = Number(pair[2].text);
    result.modelMultiplicity = Number(pair[3].text);
  }
  const cp = metadata.fragments !== undefined && source === 'explicit';
  if (cp && (metadata.fragments < 2 || pair?.length !== 2 * (metadata.fragments + 1) ||
      !pair.every(p => /^[+-]?\d+$/.test(p.text)))) {
    fail('Counterpoise 需要指定各片段的电荷、多重度和对应原子。');
    lock('charge', 'multiplicity', 'mol');
    return metadata;
  }
  if (!pair || (!cp && !metadata.oniom && pair.length !== 2) || !pair.every(p => /^[+-]?\d+$/.test(p.text))) {
    if (!pair || pair.length === 2) fail('请检查标题、电荷和多重度行，电荷与多重度应为整数。');
    else issues.push('无法识别电荷与多重度行，已保留原文。');
    lock('charge', 'multiplicity', 'mol');
    return metadata;
  }
  [spans.charge, spans.multiplicity] = pair;
  const [charge, multiplicity] = pair.map(p => Number(p.text));
  if (Number.isSafeInteger(charge)) settings.charge = charge;
  else fail('电荷须为有效整数。');
  if (positive(multiplicity)) settings.multiplicity = multiplicity;
  else fail('多重度须为有效正整数。');
  if (/^RHF$/i.test(settings.method) && multiplicity !== 1) fail('RHF 需要单重态，请核对多重度。');
  if (source !== 'explicit') {
    if (source === 'Check') checkTail(i + 1);
    if (source === 'Bohr') issues.push('Bohr 坐标尚未换算为 Å，请在原文核对。');
    lock('mol');
    return metadata;
  }
  if (metadata.scan) {
    lock('mol');
    checkScan(lines.slice(i + 1), result, spinIssue);
    return metadata;
  }
  const atoms = [];
  for (i++; !blank(i); i++) {
    const parts = tokens(lines[i].text, lines[i].start);
    const atom = readAtom(parts, atoms.length, errors, metadata);
    if (!atom) {
      if (metadata.oniom) fail('请核对第 ' + (atoms.length + 1) + ' 个原子的 ONIOM 分层、坐标和连接氢。');
      else if (cp) fail('请核对第 ' + (atoms.length + 1) + ' 个原子的片段编号及坐标。');
      else if (metadata.amber) fail('请核对第 ' + (atoms.length + 1) + ' 个原子的 AMBER 原子类型、部分电荷及坐标。');
      else issues.push('第 ' + (atoms.length + 1) + ' 行原子坐标无法识别，请在原文核对。');
      lock('mol');
      return metadata;
    }
    atoms.push(atom);
    rows.push(metadata.oniom ? parts.slice(2,5) : parts.slice(-3));
  }
  if (!atoms.length) {
    fail('缺少显式原子坐标。');
    lock('mol');
  } else {
    if (metadata.connectivity) {
      while (i < lines.length && blank(i)) i++;
      const begin = i;
      while (!blank(i)) i++;
      const bonds = readConnectivity(lines.slice(begin, i), atoms);
      result.mol = { atoms, bonds: bonds ?? [], bondsInferred: false };
      if (!bonds) {
        result.mol.connectivityUnresolved = true;
        if (begin === i) fail('Geom=Connectivity 缺少附加连接表。');
        else issues.push('连接表或键级无法识别，已保留坐标，未推断化学键。请在原文核对。');
      }
    } else result.mol = { atoms, bonds: inferBonds(atoms), bondsInferred: true };
    checkTail(i);
    if (metadata.oniom) {
      if (lines.slice(i).some(l => l.text.trim())) fail('ONIOM 分层输入不支持额外的参数段。');
      try { checkLayers(result.mol,result.modelCharge,result.modelMultiplicity,spinIssue); }
      catch (e) { fail(e.message); }
    }
    if (metadata.amber && atoms.every(atom => atom.partialCharge !== undefined)) {
      const total = atoms.reduce((sum, atom) => sum + atom.partialCharge, 0);
      if (Math.abs(total - charge) > 1e-4 + 1e-12) fail('AMBER 部分电荷之和与总电荷不一致。');
    }
    if (cp) checkFragments(atoms, pair, metadata.fragments, errors);
    const issue = settings.charge != null && settings.multiplicity && spinIssue(atoms, settings);
    if (issue) fail(issue);
  }
  return metadata;
}

function readHeaders(lines, { result, spans }) {
  const { settings, issues, locked, errors } = result;
  const seen = new Set();
  for (const line of lines) {
    const key = line.text.match(/^\s*%(\w+)/)?.[1];
    if (!key) continue;
    const field = linkKeys.get(key.toLowerCase());
    const match = line.text.match(/^(\s*%\w+\s*=\s*)([^!]*?)\s*(?:!.*)?$/);
    if (!match) {
      if (field) {
        issues.push('无法识别 %' + key + '，请在原文核对。');
        if (fields[field]) locked.push(field);
      }
      continue;
    }
    const [, prefix, value] = match;
    if (path.test(value)) issues.push('%' + key + ' 含外部路径，请核对文件引用，原文已保留。');
    if (!field) continue;
    if (seen.has(field)) {
      errors.push((fields[field] || '%' + key) + ' 设置重复，请先核对原文。');
      if (fields[field]) locked.push(field);
      delete settings[field];
      delete result[field];
      continue;
    }
    seen.add(field);
    if (field === 'chk' || field === 'oldchk') {
      if (!value) errors.push('%' + key + ' 缺少检查点文件名。');
      result[field] = value;
      continue;
    }
    spans[field] = { start: line.start + prefix.length, text: value };
    if (field === 'cores') {
      if (!/^\d+$/.test(value) || !positive(+value)) errors.push('核数须为正整数。');
      else settings.cores = Number(value);
    } else {
      const mem = value.match(/^(\d+)\s*(MB|GB|TB)$/i);
      const size = mem && Number(mem[1]) * ({ MB:1, GB:1024, TB:1048576 })[mem[2].toUpperCase()];
      if (positive(size)) settings.memMB = size;
      else if (!mem && /^\d+\s*(?:[KMGT]?[BW])?$/i.test(value) && parseInt(value, 10) > 0) {
        issues.push('内存单位未换算，请在原文核对 %mem。');
        locked.push('memMB');
      } else errors.push('内存必须为正，请检查 %mem 数值与单位。');
    }
  }

}

function readRoute(str, offset, metadata) {
  const { result, spans } = metadata;
  const { settings, issues, locked, errors } = result;
  const active = str.replace(/!.*/g, comment => ' '.repeat(comment.length));
  const parts = tokens(active, offset);
  const levels = parts.filter(p => !requiresBasis(p.text) || p.text.includes('/') && !/^iop\(/i.test(p.text));
  const oniom = isOniom(levels[0]?.text);
  if (/\boniom\b/i.test(active) && (!oniom || levels.length !== 1))
    errors.push('ONIOM 方法超出支持的两层方法和内置基组范围。');
  const [method, basis = ''] = oniom ? [levels[0].text] : levels[0]?.text.split('/') || [];
  const standalone = method && !requiresBasis(method);
  if (levels.length === 1 && (standalone && levels[0].text === method ||
      levels[0].text === method + '/' + basis && orbital.test(method) && orbital.test(basis))) {
    if (standalone && basis) errors.push(method + ' 不需要单独的基组。');
    spans.level = levels[0];
    spans.route = { start: offset, text: str };
    settings.method = method;
    metadata.oniom = oniom;
    settings.basis = basis;
    settings.route = parts.filter(p => p !== levels[0]).map(p => p.text).join(' ');
    try {
      const words = routeWords(settings.route);
      metadata.words = words;
      metadata.amber = /^amber$/i.test(method);
      metadata.supplemental = supplementalInput(words, basis);
      metadata.scan = words.some(w => /^scan\b/i.test(w));
      checkProtocol(method, words);
    } catch (e) {
      errors.push(e.message);
    }
    if (/[!@]/.test(str)) {
      issues.push('关键词含注释或外部引用，请在原文编辑。');
      locked.push('route');
    }
  } else {
    if (!active.trim() || parts.some(p => /^\/|\/$/.test(p.text))) errors.push('请补全方法和基组。');
    issues.push('无法拆分方法与基组，请在原文编辑计算关键词。');
    locked.push('method', 'basis', 'route');
  }
  const source = geometry(active);
  metadata.connectivity = connectivity.test(active);
  const fragments = active.match(/\bcounterpoise\s*=\s*(\d+)\b/i);
  if (fragments) metadata.fragments = Number(fragments[1]);
  result.geometrySource = source;
  result.allCheck = source === 'AllCheck';
  result.needsCheckpoint = !!result.oldchk || source === 'AllCheck' || source === 'Check' || readsCheckpoint(active);
  if (result.needsCheckpoint) {
    if (!result.chk && !result.oldchk) errors.push('读取检查点需要指定 %chk 或 %oldchk。');
    else issues.push('需核对输入检查点的来源与可用性。');
  }
  return source;
}

export function parseGjf(text) {
  const { result } = inspect(text);
  result.issues.push(...result.errors);
  return result;
}

export { validate as validateField };

function validate(key, value) {
  if (key === 'method' && isOniom(value)) return;
  if (key === 'method' && /^oniom\b/i.test(value)) throw new Error('ONIOM 请使用完整的两层方法和内置基组。');
  if (key === 'charge' && !Number.isSafeInteger(value)) throw new Error('电荷须为整数。');
  if (['cores', 'memMB', 'multiplicity'].includes(key) && !positive(value))
    throw new Error(fields[key] + '须为正整数。');
  if (['method', 'basis'].includes(key) && (typeof value !== 'string' || !orbital.test(value)))
    throw new Error('请检查' + fields[key] + '，不能含空格或路径。');
  if (key === 'route' && (typeof value !== 'string' || linesBreak.test(value) || /[#%!]/.test(value) ||
      path.test(value.replace(/\bIOp\([\d/,+\s=-]+\)/gi, ''))))
    throw new Error('关键词须写在一行，不含方法、基组、路径或额外指令。');
}

function validateAtoms(mol) {
  if (!Array.isArray(mol?.atoms) || !mol.atoms.length) throw new Error('需要至少一个原子的坐标。');
  for (const atom of mol.atoms) {
    if (atom.freeze !== undefined && atom.freeze !== 0 && atom.freeze !== -1)
      throw new Error('原子冻结标志须为 -1 或 0。');
    if (ELEMENTS.indexOf(atom.element) < 1 || !axes.every(k => Number.isFinite(atom[k])))
      throw new Error('存在无法识别的元素或无效坐标。');
  }
}

// A.03 can interpret an integer Cartesian value as an atom freeze flag.
function cartesian(value) {
  const [mantissa, exponent] = String(value).split('e');
  const decimal = mantissa.includes('.') ? mantissa : mantissa + '.0';
  return exponent === undefined ? decimal : decimal + 'E' + exponent;
}

export function patchGjf(text, changes) {
  if (!Object.keys(changes).length) return text;
  const { result, spans, rows, start } = inspect(text);
  const { settings, locked, mol } = result;
  const patches = [], headers = [];
  const updated = { ...settings, ...changes };
  const levelChanged = updated.method !== settings.method || updated.basis !== settings.basis;
  const routeChanged = updated.route !== settings.route;
  if (isOniom(updated.method) !== isOniom(settings.method))
    throw new Error('切换 ONIOM 方法时需要同时修改分层结构，请使用专项设置。');
  if (isOniom(updated.method) && routeChanged) checkOniomRoute(routeWords(updated.route));
  function replace(span, value) {
    patches.push({ ...span, value });
  }
  for (const [key, value] of Object.entries(changes)) {
    if (!Object.hasOwn(fields, key)) throw new Error('不支持的表单字段。');
    if (Object.hasOwn(settings, key) && settings[key] === value) continue;
    if (locked.includes(key)) throw new Error((result.allCheck ? 'Geom=AllCheck ' : '') +
      fields[key] + '存在重复设置或无法安全定位，请在原文核对。');
    if (key === 'method' || key === 'basis') continue;
    validate(key, value);
    if (key === 'mol') {
      validateAtoms(value);
      if (value.atoms.length !== mol.atoms.length || value.atoms.some((a, i) =>
        a.id !== mol.atoms[i].id || a.element !== mol.atoms[i].element))
        throw new Error('原子数量、顺序或标识已改变，无法安全保留原文中的原子引用。');
      value.atoms.forEach((a, i) => axes.forEach((k, j) => {
        if (a[k] !== mol.atoms[i][k]) replace(rows[i][j], cartesian(a[k]));
      }));
    } else if (!spans[key]) {
      headers.push(key === 'cores' ? '%nprocshared=' + value : '%mem=' + value + 'MB');
    } else if (key === 'route') {
      if (geometry(value) !== geometry(settings.route))
        throw new Error('几何来源或坐标单位会改变，请在原文同时核对各段。');
      replace(spans.route, (levelText(updated) + ' ' + value).trimEnd());
    } else replace(spans[key], key === 'memMB' ? value + 'MB' : value);
  }
  if (levelChanged && !routeChanged) replace(spans.level, levelText(updated));
  if (headers.length) {
    const eol = text.match(/\r\n|\n|\r/)?.[0] || '\n';
    replace({ start, text: '' }, headers.join(eol) + eol);
  }
  for (const p of patches.sort((a, b) => b.start - a.start))
    text = text.slice(0, p.start) + p.value + text.slice(p.start + p.text.length);
  return text;
}

// Only top-level words select the task. Keep grouped options and nested parentheses intact.
export function routeTokens(route) {
  const words = [];
  let depth = 0, start = 0;
  for (let i = 0; i < route.length; i++) {
    const c = route[i];
    if (c === '(') depth++;
    if (c === ')' && --depth < 0) break;
    if (depth === 0 && /[\s,]/.test(c)) {
      let end = i;
      while (end < route.length && /\s/.test(route[end])) end++;
      if (end !== i && (route[i-1] === '=' || route[end] === '=')) {
        i = end - 1;
        continue;
      }
      if (start < i) words.push({ start, end:i, text:route.slice(start, i) });
      start = end === i ? i + 1 : end;
      i = start - 1;
    }
  }
  if (depth !== 0) throw new Error('关键词中的括号不匹配。');
  if (start < route.length) words.push({ start, end:route.length, text:route.slice(start) });
  return words;
}

export function routeWords(route) {
  return routeTokens(route).map(w => w.text.replace(/\s*=\s*/g, '='));
}

function checkStability(method, words) {
  if (!supportsStable(method))
    throw new Error('自动稳定性检查仅支持已识别的 HF 或 DFT 方法。');
  const other = words.find(w => /^(?:TD|TDA|CIS[A-Z]*|IRC|IRCMax|NMR|SpinSpin|Polar|Prop(?:erties)?|Force|Scan|ADMP|BOMD|EOMCCSD|Counterpoise|Volume|DensityFit)\b/i.test(w));
  if (other) throw new Error('请为 ' + other + ' 单独核对波函数，不能自动组合稳定性检查。');
}

function checkProtocol(method, words) {
  if (isOniom(method)) checkOniomRoute(words);
  if (words.some(w => /^stable\b/i.test(w))) {
    checkStability(method, words);
    if (words.some(w => /^(?:Opt|Freq)\b/i.test(w)))
      throw new Error('请将稳定性检查与优化和频率分为独立步骤。');
  }
  if (isComposite(method) && words.some(w => /^(?:SP|Opt|Freq|IRC|TD|NMR|Stable|Force|Scan|Prop|Polar|Volume)\b/i.test(w)))
    throw new Error('组合方法自带计算流程，请移除独立任务关键词。');
  const irc = words.find(w => /^IRC\b/i.test(w));
  if (irc) {
    if (words.some(w => /^(?:Opt|Freq|NMR|Force)\b/i.test(w))) throw new Error('请为 IRC 单独建立计算步骤。');
    if (!/\b(?:CalcFC|CalcAll|RCFC|ReadCartesianFC|Restart|GradientOnly)\b/i.test(irc))
      throw new Error('请为 IRC 指定初始力常数来源，例如 CalcFC 或 RCFC。');
  }
}

function supplementalInput(words, basis) {
  if (/^gen(?:ecp)?$/i.test(basis)) return basis;
  return words.find(word =>
    /\b(?:gen(?:ecp)?|modredundant|qst[23]|readisotopes|nboread|nbo[67]read|readatoms|readradii|rdfreq|roa)\b/i.test(word) ||
    (!/^guess\b/i.test(word) && /\bread\b/i.test(word)));
}

function header(settings, title, stable, draft = false) {
  const { method, basis, cores, memMB, route } = settings;
  let level;
  if (draft && (!method || (!basis && requiresBasis(method)))) {
    if (method) validate('method', method);
    if (basis) validate('basis', basis);
    level = (method || '') + '/' + (basis || '');
  } else level = levelText(settings);
  for (const key of ['cores','memMB','route']) validate(key, settings[key]);
  if (!title?.trim() || path.test(title) || linesBreak.test(title)) throw new Error('标题不能为空或包含路径、换行。');
  const name = title.trim().replace(/[^\p{L}\p{N}_.-]+/gu, '_');
  if (stable && name !== title) throw new Error('请先核对检查点文件名，去除空格或特殊字符。');
  const words = routeWords(route);
  if (draft && isOniom(method)) checkOniomRoute(words);
  const supplemental = supplementalInput(words, basis);
  if (!draft && supplemental)
    throw new Error(supplemental + ' 需要附加输入段，请在原文核对并保留相关数据。');
  const needsRef = ['AllCheck', 'Check'].includes(geometry(route)) || readsCheckpoint(route);
  const lines = ['%nprocshared=' + cores, '%mem=' + memMB + 'MB'];
  if (stable) lines.push('%oldchk=' + name + '.chk');
  if (!draft || !needsRef) lines.push('%chk=' + name + (stable ? '-stable' : '') + '.chk');
  let keywords = route;
  if (stable) {
    checkStability(method, words);
    const extras = words.filter(w => !/^(opt|freq|stable|geom(?:etry)?|guess|sp)\b/i.test(w));
    const stability = words.findLast(w => /^stable\b/i.test(w)) || 'Stable=Opt';
    keywords = [...extras, stability, 'Geom=AllCheck', 'Guess=Read'].join(' ');
  } else if (!draft) {
    checkProtocol(method, words);
    if (/^amber$/i.test(method)) throw new Error('AMBER 需要在原文指定每个原子的原子类型。');
    if (words.some(w => /^Counterpoise\b/i.test(w))) throw new Error('Counterpoise 需要在原文指定各片段的电荷、多重度和对应原子。');
    if (words.some(w => /^scan\b/i.test(w))) throw new Error('刚性 Scan 需要在原文指定 Z 矩阵和扫描变量。');
    if (needsRef || geometry(route) !== 'explicit')
      throw new Error('新建独立坐标输入前，请先处理检查点引用或坐标单位，核对 Guess=Read 和 Geom。');
  }
  lines.push(('#p ' + level + ' ' + keywords).trimEnd());
  return lines.join('\n') + '\n\n';
}

function renderInput(mol, settings, title, draft) {
  const prefix = header(settings, title, false, draft);
  const source = geometry(settings.route);
  if (source === 'AllCheck') return prefix;
  if (source === 'Bohr') throw new Error('当前坐标为 Å，不能直接按 Bohr 写入。');
  validate('charge', settings.charge);
  validate('multiplicity', settings.multiplicity);
  const lines = [title, '', settings.charge + ' ' + settings.multiplicity];
  if (source === 'Check') return prefix + lines.join('\n') + '\n\n';
  validateAtoms(mol);
  const layered = isOniom(settings.method) && (!draft || mol.atoms.some(a => a.layer !== undefined) ||
    settings.modelCharge !== undefined || settings.modelMultiplicity !== undefined);
  if (layered) {
    validateMol(mol);
    checkLayers(mol,settings.modelCharge,settings.modelMultiplicity,spinIssue);
    const model = settings.modelCharge + ' ' + settings.modelMultiplicity;
    lines[2] += ' ' + model + ' ' + model;
  }
  const issue = spinIssue(mol.atoms, settings);
  if (!draft && issue) throw new Error(issue);
  if (!draft && /^RHF$/i.test(settings.method) && settings.multiplicity !== 1)
    throw new Error('RHF 需要单重态，请核对多重度。');
  for (const { element, freeze, x, y, z, layer, linkedTo } of mol.atoms) {
    const atom = !layered && freeze === undefined ? element : element + ' ' + (freeze ?? 0);
    const suffix = layered ? ' ' + layer + (linkedTo === undefined ? '' : ' H ' + linkedTo) : '';
    lines.push(atom + ' ' + [x, y, z].map(cartesian).join(' ') + suffix);
  }
  if (connectivity.test(settings.route)) {
    if (mol.bondsInferred || mol.connectivityUnresolved || !Array.isArray(mol.bonds)) {
      if (draft) return prefix + lines.join('\n') + '\n\n';
      throw new Error('Geom=Connectivity 需要已核对的附加连接表，请在原文编辑。');
    }
    validateMol(mol);
    const index = new Map(mol.atoms.map((a, i) => [a.id, i]));
    const table = mol.atoms.map((_, i) => [i + 1]);
    for (const { a, b, order } of mol.bonds) {
      const x = index.get(a), y = index.get(b);
      if (order > 3) throw new Error('附加连接表含未支持的键级。');
      table[Math.min(x, y)].push(Math.max(x, y) + 1, order.toFixed(1));
    }
    lines.push('', ...table.map(row => row.join(' ')));
  }
  return prefix + lines.join('\n') + '\n\n';
}

export function makeGjf(mol, settings, title) {
  return renderInput(mol, settings, title, false);
}

export function draftHeader(settings, title) {
  return header(settings, title, false, true);
}

// For the editable raw-text tab only. Re-parse the completed text before export.
export function draftGjf(mol, settings, title) {
  return renderInput(mol, settings, title, true);
}

export function makeStabilityGjf(settings, title) {
  return header(settings, title, true);
}
