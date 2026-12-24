# 图标与化学数据来源

## 图标与字体

OrbNest 的[应用标志](../ui/mark.svg)和[界面图标](../ui/icons.mjs)由项目用 SVG 几何图形和路径绘制。[文档图标](images/icon.svg)沿用应用标志，加上深色圆角底。制作 [Windows 图标](../src-tauri/icons/icon.ico)时，先给标志加上圆角底，再用 sharp 栅格化，合成包含 16、24、32、48、64、128、256 像素七种尺寸的 ICO。界面使用系统字体，便携包不附带字体文件。

## 发布页

[浅色封面](images/orbnest.png)和[深色封面](images/orbnest-dark.png)从结构库的水分子（`solvWater`）坐标和连接关系绘制，使用独立的材质、光照和视角。[下载按钮](images/download.svg)用 SVG 绘制。

[三种振动示意](images/water-modes.gif)以同一份水分子坐标为起点，按键角变化、同向伸缩和反向伸缩绘制。绘制时固定质心，减小整体转动。振幅与播放周期为便于观察而设，未使用计算得到的频率或位移向量。可对照 [MIT 的振动模式讲义](https://symm4ml.mit.edu/symm4ml_s26/notes/vibrational-modes)和[布法罗大学的水分子振动说明](https://www.eng.buffalo.edu/~ajs42/pchem/water/water.html)。

[灵动岛演示](images/island-preview.gif)由 OrbNest 1.1.0 的实际界面组件渲染，使用模拟的保存和编辑操作，背景为演示绘制。

教程截图取自 OrbNest 1.0.0 的实际前端，使用本地离线演示环境。文件选择、任务队列和输入输出由演示接口提供。带有「演示记录 · 非实算」的图使用合成数据，仅供辨认控件和核验顺序。蓝框与数字为教程标注。

## 结构预设

583 项预设分为 12 类，分别编写在[结构表](../tools/structures/)中。每行记录标识符、中英文名称、SMILES 和连接位点，部分条目另标自旋多重度或仅供接枝。同一分子可按不同连接位点列出多项。

有机物命名参考 [IUPAC Blue Book](https://iupac.org/what-we-do/books/bluebook/)，也保留常用名和缩写。结构写法参考 [OpenSMILES](https://opensmiles.org/opensmiles.html)。以[单体表](../tools/structures/monomers.tsv)中的 `monoTegdma` 为例，三乙二醇二甲基丙烯酸酯的结构可对照 [PubChem CID 7979](https://pubchem.ncbi.nlm.nih.gov/compound/7979) 和 [Sigma-Aldrich 261548](https://www.sigmaaldrich.com/US/en/product/aldrich/261548)。这些资料用于核对部分条目，结构表未逐条记录外部出处。

[生成脚本](../tools/make-catalog.py)使用 RDKit 2025.09.3 解析 SMILES、补氢并绘制[二维结构图](../ui/catalog-drawings.mjs)。[三维坐标](../ui/catalog-data.mjs)多数由固定随机种子的构象生成方法得到，参数可用时再用 MMFF 或 UFF 力场调整。部分小分子采用理想化几何。坐标仅供建模起步，计算前请核对构型、电荷和自旋。重建方法见[构建说明](BUILD.md)。

## 元素周期表

[元素表](../ui/periodic.mjs)的简明标准原子量和方括号内的质量数参照 IUPAC 2022 年 5 月 4 日版元素周期表，简体中文元素名参照中国化学会。原表链接与 RDKit 等组件的许可见[第三方声明](../notices/README.md)。
