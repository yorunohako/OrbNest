"""Build OrbNest's static, offline structure library with RDKit 2025.09.3."""
import csv
import json
import math
import re
import xml.etree.ElementTree as ET
from pathlib import Path

from rdkit import Chem, rdBase
from rdkit.Chem import AllChem, Descriptors, rdMolDescriptors, rdDepictor
from rdkit.Chem.Draw import rdMolDraw2D

ROOT = Path(__file__).resolve().parents[1]
GROUPS = {
    "quick": "基础片段", "carbon": "烃基与脂环", "rings": "芳环与杂环",
    "functional": "官能团", "solvents": "溶剂与小分子", "monomers": "单体与短链",
    "inorganic": "无机分子", "ions": "离子", "radicals": "自由基",
    "amino": "氨基酸", "sugar": "糖与多元醇", "natural": "天然小分子",
}
CONVENTIONAL = dict(
    inorgAmmonia='NH3', inorgHydrogenChloride='HCl', inorgHydrogenBromide='HBr',
    inorgSulfurDioxide='SO2', inorgSulfurTrioxide='SO3', inorgPhosphoricAcid='H3PO4',
    inorgCarbonicAcid='H2CO3', inorgBoricAcid='H3BO3', inorgSulfuricAcid='H2SO4',
    ionAmmonium='NH4', ionHydroxide='OH', ionSulfate='SO4', ionHydrogenSulfate='HSO4',
    ionSulfite='SO3', ionPhosphate='PO4', ionHydrogenPhosphate='HPO4',
    ionDihydrogenPhosphate='H2PO4', ionBicarbonate='HCO3', ionThiocyanate='SCN',
    radHydroxyl='OH', radAmino='NH2', funcTrifluoromethoxy='OCF3', funcSulfo='SO3H')


# Idealized directions for small planar species. All distances are modeling
# estimates in Å, with no experimental coordinates or measured bond angles.
LINEAR = {"inorgCarbonDioxide", "inorgNitrousOxide"}
PLANAR = {"inorgSulfurTrioxide", "radMethyl"}
BENT = {"inorgSulfurDioxide", "inorgOzone", "inorgHydrogenSulfide",
        "radNitrogenDioxide", "radHydroperoxyl", "radAmino"}


def planar_seed(key, mol):
    degree = 3 if key in PLANAR else 2
    center, = (a for a in mol.GetAtoms() if a.GetDegree() == degree)
    if mol.GetNumAtoms() != degree + 1 or mol.GetNumBonds() != degree:
        raise ValueError("expected a single center and terminal atoms")
    if key in LINEAR:
        step = math.pi
    elif key == "inorgHydrogenSulfide":
        step = math.pi / 2
    elif key == "radNitrogenDioxide":
        step = 3 * math.pi / 4
    elif key in {"radHydroperoxyl", "radAmino"}:
        step = math.acos(-1 / 3)
    else:
        step = math.tau / 3

    radii = Chem.GetPeriodicTable().GetRcovalent
    xyz = [None] * mol.GetNumAtoms()
    xyz[center.GetIdx()] = [0, 0, 0]
    for i, bond in enumerate(center.GetBonds()):
        end = bond.GetOtherAtom(center)
        order = bond.GetBondTypeAsDouble()
        # Share the pi bond between equivalent terminals. For N2O, average
        # the N#N-O and N=N=O forms. Keep the input graph and charges intact.
        if key in {"inorgOzone", "radNitrogenDioxide", "inorgNitrousOxide"}:
            order = 2.5 if end.GetSymbol() == "N" else 1.5
        # Heuristic contraction of the single-bond radius sum for multiple bonds.
        r = (radii(center.GetAtomicNum()) + radii(end.GetAtomicNum())) / order**0.2
        xyz[end.GetIdx()] = [r * math.cos(i * step), r * math.sin(i * step), 0]
    return xyz


def geometry(key, mol, seed=23417):
    if mol.GetNumAtoms() == 1:
        return [[0, 0, 0]]
    if mol.GetNumAtoms() == 2:
        if Chem.GetFormalCharge(mol):
            # These ions have single bonds in the input. UFF cannot reliably
            # type all their charge states, in particular the sulfur in HS-.
            if mol.GetBondWithIdx(0).GetBondType() != Chem.BondType.SINGLE:
                raise ValueError("expected a singly bonded diatomic ion")
            radii = Chem.GetPeriodicTable().GetRcovalent
            d = sum(radii(a.GetAtomicNum()) for a in mol.GetAtoms()) / 2
        else:
            # RDKit's UFF stretch parameters give a starting separation directly.
            params = AllChem.GetUFFBondStretchParams(mol, 0, 1)
            if params is None:
                raise ValueError("missing UFF stretch parameters")
            d = params[1] / 2
        return [[-d, 0, 0], [d, 0, 0]]
    if key in LINEAR | PLANAR | BENT:
        return planar_seed(key, mol)
    p = AllChem.ETKDGv3()
    p.randomSeed = seed
    p.useSmallRingTorsions = True
    if AllChem.EmbedMolecule(mol, p) == -1:
        p.useRandomCoords = True
        if AllChem.EmbedMolecule(mol, p) == -1:
            raise ValueError("3D embedding failed")
    if AllChem.MMFFHasAllMoleculeParams(mol):
        AllChem.MMFFOptimizeMolecule(mol, maxIters=500)
    elif AllChem.UFFHasAllMoleculeParams(mol):
        AllChem.UFFOptimizeMolecule(mol, maxIters=500)
    return mol.GetConformer().GetPositions().tolist()


def drawing(source, site, only):
    mol = Chem.Mol(source)
    if only:
        mol = Chem.RWMol(mol)
        center = mol.GetAtomWithIdx(site)
        if center.GetNumExplicitHs():
            center.SetNumExplicitHs(center.GetNumExplicitHs()-1)
        mol.AddBond(site, mol.AddAtom(Chem.Atom(0)), Chem.BondType.SINGLE)
        Chem.SanitizeMol(mol)
    rdDepictor.Compute2DCoords(mol)
    drawer = rdMolDraw2D.MolDraw2DSVG(240, 160)
    opts = drawer.drawOptions()
    opts.clearBackground = False
    opts.padding = .12
    opts.bondLineWidth = 2.15
    opts.maxFontSize = 35
    opts.updateAtomPalette({6: (.15, .16, .18), 7: (.17, .36, .72), 8: (.8, .19, .18)})
    drawer.DrawMolecule(mol)
    drawer.FinishDrawing()
    # Keep only static paths and presentation attributes. No CSS or external resources.
    out = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 160" aria-hidden="true">']
    for node in ET.fromstring(drawer.GetDrawingText()):
        tag = node.tag.split('}')[-1]
        if tag not in ("path", "ellipse"):
            raise ValueError(f"unsupported drawing node {tag}")
        attrs = dict(node.attrib)
        style = attrs.pop('style', '')
        attrs.update(pair.split(':', 1) for pair in style.split(';') if ':' in pair)
        allowed = ('d', 'rx', 'ry', 'cx', 'cy', 'stroke', 'fill', 'stroke-width', 'stroke-dasharray')
        body = ' '.join(f'{k}="{" ".join(attrs[k].split())}"' for k in allowed if k in attrs)
        out.append(f'<{tag} {body}/>')
    if site >= 0:
        p = drawer.GetDrawCoords(site)
        out.append(f'<circle cx="{p.x:.1f}" cy="{p.y:.1f}" r="9" fill="#ff971c" fill-opacity=".17" stroke="#df811c" stroke-width="2.8"/>')
    return ''.join(out) + '</svg>'


def build(group, row):
    key, label, en, smiles, anchor, *extra = row
    if not re.fullmatch('[A-Za-z][A-Za-z0-9]+', key) or not label or not en:
        raise ValueError("invalid id or label")
    site = -1 if anchor == '-' else int(anchor)
    only = extra == ["attachOnly"]
    mult = int(extra[0]) if extra and not only else 1
    if len(extra) > 1 or (only and site == -1):
        raise ValueError("invalid options")
    base = Chem.MolFromSmiles(smiles)
    if base is None or len(Chem.GetMolFrags(base)) != 1:
        raise ValueError("invalid or disconnected SMILES")
    charge = Chem.GetFormalCharge(base)
    mol = Chem.AddHs(base)
    if site >= 0:
        atom = mol.GetAtomWithIdx(site)
        if not any(a.GetAtomicNum() == 1 for a in atom.GetNeighbors()) or charge or mult != 1:
            raise ValueError("attachment site must have a substitutable H in a neutral closed shell")
    electrons = sum(a.GetAtomicNum() for a in mol.GetAtoms()) - charge
    if mult < 1 or electrons < mult-1 or (electrons - mult + 1) % 2:
        raise ValueError("invalid multiplicity")
    if key != 'inorgOxygen' and sum(a.GetNumRadicalElectrons() for a in mol.GetAtoms()) != mult-1:
        raise ValueError("check spin state")
    xyz = geometry(key, mol)
    if site >= 0 and atom.GetSymbol() == 'O':
        # Reject H-bonded folds that bury the O-H exit direction. Try a bounded
        # set of conformers without relaxing the editor's clash threshold.
        h = next(a.GetIdx() for a in atom.GetNeighbors() if a.GetAtomicNum() == 1)
        for attempt in range(8):
            d = math.dist(xyz[h], xyz[site])
            tip = [x + (y-x)*1.42/d for x,y in zip(xyz[site], xyz[h])]
            if all(math.dist(tip, pos) > 1.95 for i,pos in enumerate(xyz) if i not in (h,site)):
                break
            xyz = geometry(key, mol, 23418+attempt)
    if len(xyz) != mol.GetNumAtoms():
        raise ValueError("atom count mismatch")
    if mol.GetNumConformers():
        # Detect inversions of specified stereocentres after embedding and minimization.
        probe = Chem.Mol(mol)
        Chem.AssignStereochemistryFrom3D(probe, replaceExistingTags=True)
        for a, b in zip(mol.GetAtoms(), probe.GetAtoms()):
            if a.HasProp('_CIPCode') and (not b.HasProp('_CIPCode') or a.GetProp('_CIPCode') != b.GetProp('_CIPCode')):
                raise ValueError(f"stereo mismatch at atom {a.GetIdx()}")
    for i, p in enumerate(xyz):
        if not all(math.isfinite(t) for t in p) or any(math.dist(p, q) < .5 for q in xyz[:i]):
            raise ValueError("invalid or overlapping atoms")
    Chem.Kekulize(mol, clearAromaticFlags=True)
    bonds = [[b.GetBeginAtomIdx(), b.GetEndAtomIdx(), int(b.GetBondTypeAsDouble())] for b in mol.GetBonds()]
    if any(order not in (1, 2, 3) or not .5 < math.dist(xyz[i], xyz[j]) < 2.8 for i, j, order in bonds):
        raise ValueError("check bond length/order")
    atoms = []
    for a, pos in zip(mol.GetAtoms(), xyz):
        record = [a.GetSymbol(), *[round(t, 5) for t in pos]]
        if a.GetFormalCharge() or a.GetNumRadicalElectrons():
            record.extend([a.GetFormalCharge(), a.GetNumRadicalElectrons()])
        atoms.append(record)
    formula = re.sub(r'[+-]\d*$', '', rdMolDescriptors.CalcMolFormula(base))
    mass = Descriptors.MolWt(base)
    if only:
        def uncap(match):
            n = int(match[1] or 1) - 1
            return '' if not n else 'H' + (str(n) if n > 1 else '')
        formula = re.sub(r'H(\d*)(?![a-z])', uncap, formula, count=1)
        mass -= Chem.GetPeriodicTable().GetAtomicWeight(1)
    formula = CONVENTIONAL.get(key, formula)
    data = dict(id=key, label=label, en=en, group=group, site=site, attachOnly=only,
                charge=charge, multiplicity=mult, formula=formula, mass=round(mass, 3),
                atoms=atoms, bonds=bonds)
    picture = drawing(base, site, only)
    if site >= 0:
        base.GetAtomWithIdx(site).SetAtomMapNum(1)
    return data, picture, Chem.MolToSmiles(base)


def main():
    if rdBase.rdkitVersion != "2025.09.3":
        raise ValueError("Expected RDKit 2025.09.3")
    items, pictures, graphs, errors = [], {}, {}, []
    for file, group in GROUPS.items():
        path = ROOT/'tools'/'structures'/f'{file}.tsv'
        with path.open(encoding='utf-8-sig') as stream:
            for line, row in enumerate(csv.reader(stream, delimiter='\t'), 1):
                try:
                    item, svg, graph = build(group, row)
                    key = item['id']
                    if key in pictures or graph in graphs:
                        raise ValueError(f"duplicate ID or site: {graphs.get(graph)}")
                    items.append(item)
                    pictures[key] = svg
                    graphs[graph] = key
                except Exception as e:
                    errors.append(f'{file}:{line} {row[0]} {e}')
    if errors:
        raise SystemExit('\n'.join(errors))
    for name, obj in [('data', items), ('drawings', pictures)]:
        text = json.dumps(obj, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
        (ROOT / 'ui' / f'catalog-{name}.mjs').write_text(
            '// Generated by tools/make-catalog.py\nexport default ' + text + '\n', encoding='utf-8', newline='\n')
    print(f"{len(items)} presets, {sum(i['site'] >= 0 for i in items)} attachable")


if __name__ == '__main__':
    main()
