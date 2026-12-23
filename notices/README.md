# OrbNest 1.0.0 第三方软件与数据来源

OrbNest 自有代码采用 MIT 许可。第三方组件保留各自的版权和许可。分发 Windows x64 便携包时，请保留本目录及其全部文件。

## 桌面程序

- [Rust 依赖清单及许可原文](rust-notices.txt)列出 Windows 常规依赖树中的 208 个包版本，包括 Tauri 2.12.5 和过程宏。每个包名下提供对应版本的来源。单独用于构建的工具未列入该清单。
- Rust 1.99.1 标准库的版权和依赖见[标准库声明](COPYRIGHT-library.html)。Rust 项目提供 MIT 或 Apache-2.0 许可，另有注明的部分适用各自的条款。随附该版本的 [MIT 原文](rust-MIT.txt)，[许可清单说明](https://github.com/rust-lang/rust/blob/58cf8f9c35b355199727627d07ae34a4e2846d67/COPYRIGHT)见 Rust 项目。
- [WebView2 的 Rust 绑定](webview2-rs.txt)采用 MIT 许可，涵盖 webview2-com 0.39.1、webview2-com-sys 0.39.1 和 webview2-com-macros 0.8.1。程序静态链接 [Microsoft.Web.WebView2 1.0.3800.47](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.3800.47/License) 的加载器，适用[微软的三条款 BSD 许可](WebView2-SDK.txt)。WebView2 运行时由系统提供，便携包不含该运行时。

## MPL-2.0 组件源码

以下组件均使用未经修改的上游源码。可点击包名免费下载对应版本的源码压缩包，按 [Mozilla Public License 2.0](https://www.mozilla.org/MPL/2.0/) 使用、修改和再分发。许可全文也收录在 [Rust 依赖清单](rust-notices.txt) 的 T028、T041 和 T082 条目中。

| 源码包 | SHA-256 |
| --- | --- |
| [cssparser 0.37.0](https://static.crates.io/crates/cssparser/cssparser-0.37.0.crate) | `8c9cdaae01d5ed7882b04d795e7f752f46ff52d2fa3b50a20d28c464510bba98` |
| [cssparser-macros 0.7.1](https://static.crates.io/crates/cssparser-macros/cssparser-macros-0.7.1.crate) | `d045de693cb712d0b22c6a64be5b953f67b3ce00ab5ad3dd5d8b441886ab8e1a` |
| [dtoa-short 0.3.5](https://static.crates.io/crates/dtoa-short/dtoa-short-0.3.5.crate) | `cd1511a7b6a56299bd043a9c167a6d2bfb37bf84a6dfceaba651168adfb43c87` |
| [option-ext 0.2.0](https://static.crates.io/crates/option-ext/option-ext-0.2.0.crate) | `04744f49eae99ab78e0d5c0b603ab218f515ea8cfe5a456d7629ad883a3b6e7d` |
| [selectors 0.38.0](https://static.crates.io/crates/selectors/selectors-0.38.0.crate) | `8adfa1c298912827b8a28b223b3b874357397ae706e6190acd9bf28cee99114d` |

## 结构库与元素表

结构库使用 [RDKit 2025.09.3](https://github.com/rdkit/rdkit/tree/Release_2025_09_3) 预生成二维图与三维建模初值。便携包仅含生成的静态内容，无需安装 RDKit 或 Python。RDKit 的版权与三条款 BSD 许可见 [RDKit.txt](RDKit.txt)。

元素表中的简明标准原子量及方括号内的质量数参照 [IUPAC 2022 年 5 月 4 日版元素周期表](https://iupac.org/what-we-do/periodic-table-of-elements/)，中文元素名参照[中国化学会](https://www.chemsoc.org.cn/a2613.html)。
