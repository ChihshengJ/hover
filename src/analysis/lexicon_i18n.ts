/**
 * The part of the lexicon for text that is not English: heading names in other
 * languages, and the folding that lets patterns written for ASCII match text
 * set in other scripts (full-width forms, accents, spaced-out CJK headings).
 *
 * English names stay in `lexicon.ts`, which builds its patterns from them plus
 * the names here.
 */

// ============================================
// Text Folding
// ============================================

/**
 * Full-width ASCII forms (U+FF01–U+FF5E: "［１］", "Ｌｉｕ", "３－７") as plain
 * ASCII, and the ideographic space as a space. CJK typesetting sets Latin text,
 * digits and brackets this way, which no pattern here (`\d`, `\[`, `[A-Z]`)
 * matches. One code unit in, one out, so character offsets stay valid.
 */
export function foldFullWidth(text: string): string {
  if (!/[\uff01-\uff5e\u3000]/.test(text)) return text;
  return text.replace(/[\uff01-\uff5e\u3000]/g, (c) =>
    c === "\u3000" ? " " : String.fromCharCode(c.charCodeAt(0) - 0xfee0),
  );
}

/**
 * A heading line as the reference-section patterns expect it: the space that
 * CJK typesetting puts between the characters of a heading ("参 考 文 献",
 * "참 고 문 헌") is closed up, a trailing colon ("参考文献：", "References:") is
 * dropped, and accents are removed, so "REFERENCIAS BIBLIOGRAFICAS" printed
 * without them still matches. Run it after `foldFullWidth`, so a full-width
 * colon is already ASCII. Not for text whose offsets matter: removing an
 * accent can shorten it.
 */
export function normalizeHeadingText(text: string): string {
  return stripAccents(
    text
      .replace(/(?<=[\u3400-\u9fff\uac00-\ud7af])\s+(?=[\u3400-\u9fff\uac00-\ud7af])/g, "")
      .replace(/\s*:\s*$/, ""),
  );
}

/** Combining marks removed ("Références" → "References"); Hangul and kana recomposed. */
export function stripAccents(text: string): string {
  if (/^[\x00-\x7f]*$/.test(text)) return text;
  return text.normalize("NFD").replace(/\p{M}/gu, "").normalize("NFC");
}

// ============================================
// Heading Names by Language
// ============================================

/** The heading names one language adds to the English ones. */
interface LanguageHeadings {
  /** Headings that open a reference list. */
  references?: readonly string[];
  /** Headings of sections that follow a reference list, and so end it. */
  endOfReferences?: readonly string[];
  /** Other section headings, for outline detection. */
  sections?: readonly string[];
}

/**
 * Heading names by language. Reference headings are only names that head
 * nothing else: "Sources", "Quellen" and "Literatura" (Spanish, Portuguese,
 * Polish) can also head a section of the body, so they are left out. Russian
 * is left out for now: Problemy Endokrinologii draws its heading after the
 * entries under it, and the backward probe finds those lists better than the
 * heading does.
 */
const HEADINGS_BY_LANGUAGE: Record<string, LanguageHeadings> = {
  de: {
    references: [
      "literatur",
      "literaturverzeichnis",
      "literaturangaben",
      "zitierte literatur",
      "verwendete literatur",
      "quellen- und literaturverzeichnis",
      "bibliographie",
    ],
    endOfReferences: ["anhang", "danksagung"],
  },
  fr: {
    references: [
      "références",
      "références bibliographiques",
      "bibliographie",
      "ouvrages cités",
    ],
    endOfReferences: ["annexe", "annexes", "remerciements"],
  },
  es: {
    references: [
      "referencias",
      "referencias bibliográficas",
      "bibliografía",
      "bibliografía citada",
      "literatura citada",
      "obras citadas",
    ],
    endOfReferences: ["anexo", "anexos", "apéndice", "agradecimientos"],
  },
  pt: {
    references: [
      "referências",
      "referências bibliográficas",
      "bibliografia",
    ],
    endOfReferences: ["anexo", "anexos", "apêndice", "agradecimentos"],
  },
  it: { references: ["riferimenti bibliografici"] },
  nl: { references: ["literatuur", "literatuurlijst"] },
  pl: { references: ["piśmiennictwo"] },
  ru: { endOfReferences: ["приложение", "приложения"] },
  ja: { references: ["引用文献"] },
  ko: { references: ["참고문헌", "참고 문헌"] },
  zh: {
    references: ["参考文献", "參考文獻"],
    endOfReferences: ["附录", "附錄"],
    sections: [
      // Simplified
      "摘要",
      "引言",
      "导论",
      "绪论",
      "前言",
      "概述",
      "概要",
      "背景",
      "研究背景",
      "方法",
      "研究方法",
      "方法论",
      "材料",
      "材料与方法",
      "材料和方法",
      "实验",
      "实验方法",
      "实验设计",
      "实验结果",
      "实验部分",
      "试验",
      "结果",
      "研究结果",
      "结果与讨论",
      "结果与分析",
      "分析",
      "数据分析",
      "讨论",
      "讨论与分析",
      "结论",
      "结论与展望",
      "总结",
      "小结",
      "结语",
      "参考文献",
      "参考资料",
      "文献",
      "引用文献",
      "致谢",
      "鸣谢",
      "附录",
      "补充材料",
      "文献综述",
      "研究综述",
      "国内外研究现状",
      "理论框架",
      "理论基础",
      "理论分析",
      "模型",
      "模型构建",
      "算法",
      "算法设计",
      "系统设计",
      "系统架构",
      "研究设计",
      "研究问题",
      "研究假设",
      "假设",
      "假说",
      "数据收集",
      "数据来源",
      "样本",
      "样本选择",
      "案例分析",
      "案例研究",
      "实证分析",
      "实证研究",
      "定性分析",
      "定量分析",
      "统计分析",
      "回归分析",
      "相关工作",
      "相关研究",
      "研究现状",
      "国内外现状",
      "局限性",
      "研究局限",
      "不足",
      "未来工作",
      "未来研究",
      "展望",
      "研究展望",
      "建议",
      "对策建议",
      "政策建议",
      "启示",
      "意义",
      "研究意义",
      "贡献",
      "创新点",
      // Traditional, common variants
      "緒論",
      "導論",
      "實驗",
      "結果",
      "結論",
      "討論",
      "參考文獻",
      "致謝",
      "附錄",
      "文獻綜述",
      "理論框架",
      "研究設計",
      "數據分析",
      "統計分析",
      "實證分析",
      "案例研究",
      "貢獻",
    ],
  },
};

/** Every language's names of one kind, each once. */
export function headingsInOtherLanguages(
  kind: keyof LanguageHeadings,
): string[] {
  const names = new Set<string>();
  for (const language of Object.values(HEADINGS_BY_LANGUAGE)) {
    for (const name of language[kind] ?? []) names.add(name);
  }
  return [...names];
}
