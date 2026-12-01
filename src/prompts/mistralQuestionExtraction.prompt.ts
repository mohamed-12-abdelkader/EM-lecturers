import { MAX_MCQ_OPTIONS, MIN_MCQ_OPTIONS } from '../types/mistralQuestionExtraction';

/** نوع المحتوى المطلوب استخراجه — مستقل عن وضع دقة العربية */
export type ExtractionContentMode = 'auto' | 'general' | 'reading_passage';

export type QuestionExtractionPromptOptions = {
  inferCorrectAnswer: boolean;
  hasPageImages?: boolean;
  /** اسم المادة — يحدد ARABIC_HIGH_ACCURACY_MODE مقابل STANDARD_EXTRACTION_MODE */
  subject?: string | null;
  /**
   * auto = السلوك الحالي (اكتشاف تلقائي)
   * general = أسئلة مستقلة فقط بدون passages
   * reading_passage = إجبار وضع قطعة + أسئلة مرتبطة
   */
  contentMode?: ExtractionContentMode | null;
};

export function normalizeExtractionContentMode(value: unknown): ExtractionContentMode {
  const raw = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/-/g, '_');
  if (
    raw === 'reading_passage' ||
    raw === 'passage' ||
    raw === 'passages' ||
    raw === 'قطعة' ||
    raw === 'قطع'
  ) {
    return 'reading_passage';
  }
  if (raw === 'general' || raw === 'normal' || raw === 'questions' || raw === 'عادي') {
    return 'general';
  }
  return 'auto';
}

function contentModeBlock(contentMode: ExtractionContentMode): string {
  if (contentMode === 'reading_passage') {
    return `## وضع المحتوى: READING_PASSAGE (إجباري)

هذا المستند قطعة قراءة / فهم مقروء وأسئلة تابعة لها.

إلزامي:
1) استخرج نص القطعة كاملاً حرفياً في passages[] — لا تلخّص ولا تعد صياغة ولا تحذف فقرة.
2) القطعة قد تمتد على أكثر من صفحة أو عمود — اجمعها بترتيب المصدر.
3) إن وُجدت عدة قطع: passages[] متعددة (p1, p2, …) واربط كل سؤال بـ passage_id الصحيح فقط.
4) كل سؤال تابع يضع passage_id للقطعة التي يعتمد عليها — لا تتركه null لأسئلة القطعة.
5) لا تخلط نص القطعة مع نص السؤال أو الاختيارات.
6) لا تعتبر عنواناً مثل «اقرأ ثم أجب» سؤالاً.
7) content_type = "reading_passage".
8) الأسئلة المستقلة تماماً (إن وُجدت بجانب القطع) تبقى passage_id = null.
9) إن كان النص غير واضح: انسخ الظاهر كما هو وعلّق في notes — ممنوع اختراع كلمات.`;
  }

  if (contentMode === 'general') {
    return `## وضع المحتوى: GENERAL (أسئلة عادية فقط)

لا تستخرج قطعاً:
- passages = [] دائماً.
- content_type = "general".
- أي تمهيد/اقتباس قصير لسؤال واحد → stimulus_text داخل السؤال و passage_id = null.
- لا تستخدم passages[] حتى لو ظهر نص طويل مشترك — ضعه كـ stimulus لنفس السؤال إن لزم.`;
  }

  return `## وضع المحتوى: AUTO (اكتشاف تلقائي)

اكتشف قطعة القراءة إن وُجدت كما في قواعد «قطعة القراءة» أدناه.
إن لم توجد: passages = [] و content_type = "general".`;
}

export type ExtractionMode = 'ARABIC_HIGH_ACCURACY_MODE' | 'STANDARD_EXTRACTION_MODE';

/** هل المادة لغة عربية؟ */
export function isArabicSubject(subject?: string | null): boolean {
  if (!subject?.trim()) return false;
  const s = subject.trim().toLowerCase().replace(/\s+/g, ' ');
  if (
    s === 'عربي' ||
    s === 'العربية' ||
    s === 'اللغة العربية' ||
    s === 'لغة عربية' ||
    s === 'لغة العربيه' ||
    s === 'اللغه العربيه' ||
    s === 'arabic' ||
    s === 'arabic language'
  ) {
    return true;
  }
  return (
    /^(اللغة|لغة)?\s*العربي[ةه]?$/.test(s) ||
    /\barabic\b/.test(s) ||
    /(^|\s)عربي($|\s)/.test(s)
  );
}

export function resolveExtractionMode(subject?: string | null): ExtractionMode {
  return isArabicSubject(subject) ? 'ARABIC_HIGH_ACCURACY_MODE' : 'STANDARD_EXTRACTION_MODE';
}

function arabicHighAccuracyBlock(): string {
  return `## الوضع النشط: ARABIC_HIGH_ACCURACY_MODE

المادة لغة عربية — الدقة النصية أولوية قصوى.

استخرج النص العربي كما هو ظاهر في الصورة، دون إعادة صياغة أو تلخيص أو تصحيح من عندك.

ركز بشكل خاص على:
- التشكيل (فتحة، ضمة، كسرة، سكون، شدة، تنوين، مد).
- الهمزات (قطع، وصل)، الألف المقصورة، الياء، التاء المربوطة/المفتوحة.
- علامات الترقيم، الأقواس، علامات التنصيص.
- الكلمات التي تحتها خط أو المظللة/المميزة.
- أي علامات أو رموز داخل السؤال.

لا تصحّح النص لغويًا. إذا كانت الكلمة مكتوبة بطريقة معيّنة في الصورة انقلها كما هي.
لا تستبدل كلمة بكلمة أخرى لأن البديل يبدو أصح لغويًا.

### بيوت الشعر (إلزامي)

عند وجود بيت شعر: حافظ على بنيته الشعرية. لا تحوّله إلى فقرة عادية.
إذا ظهر البيت شطرين، مثّله في verses + داخل stimulus_text بصدر وعجز.

مثال verses:
{
  "firstHemistich": "إذا المرء لا يرعاك إلا تكلفًا",
  "secondHemistich": "فدعه ولا تكثر عليه التأسفا"
}

في stimulus_text: صدر ثم مسافات واضحة ثم عجز، وبين البيتين \\n\\n.
إذا أكثر من بيت: حافظ على الترتيب. لا تدمج كل الأبيات في نص واحد.
البيت جزء من السؤال — ليس سؤالًا مستقلًا.
مثال: «قال الشاعر:» + أبيات + «ما إعراب كلمة …؟» = سؤال واحد.

### النحو والإعراب

انتبه للتشكيل، والكلمات المطلوب إعرابها، والأقواس، وما تحته خط، والجملة/البيت المعتمد عليه السؤال.
حافظ على التشكيل الظاهر في الصورة.

### المراجعة قبل الإخراج (عربي)

راجع داخليًا: التشكيل، الهمزات، الكلمات، الترقيم، الأبيات (شطر أول/ثاني)، حدود السؤال، الاختيارات، عدم سقوط/إضافة أي كلمة.`;
}

function standardExtractionBlock(subjectLabel: string): string {
  return `## الوضع النشط: STANDARD_EXTRACTION_MODE

المادة: "${subjectLabel}" — ليست لغة عربية.
لا تطبّق قواعد استخراج اللغة العربية (لا تفرض تركيزًا خاصًا على التشكيل/الهمزات كما في وضع العربي).

استخدم استخراجًا عاديًا عالي الدقة مع فهم بنية السؤال.

ممنوع تقسيم السؤال بسبب وجود عدة أسطر.
مثال طويل (سؤال واحد فقط مع اختياراته):
«في الشكل الموضح جسيم يحمل شحنة كهربائية (q) ويدور بمعدل منتظم في مسار دائري نصف قطره (r)، … أي هذه التغييرات يسبب زيادة شدة التيار…؟»

حافظ على:
- الأرقام، المعادلات، الرموز الرياضية والكيميائية، الوحدات، العلامات العلمية.
- ترتيب السؤال والاختيارات.
- poetry = false و verses = [] عادةً (إلا إذا ظهر شعر حرفيًا نادرًا).`;
}

/**
 * Prompt Vision/OCR لاستخراج الأسئلة — يتفرع حسب المادة (عربي عالي الدقة / عادي).
 * يحافظ على مخطط JSON الحالي للباكند (intro/stimulus/prompt + poetry/verses).
 */
export function buildQuestionExtractionPrompt(
  documentText: string,
  filename: string,
  opts: QuestionExtractionPromptOptions,
): string {
  const subject = opts.subject?.trim() || 'غير محددة';
  const mode = resolveExtractionMode(opts.subject);
  const contentMode = normalizeExtractionContentMode(opts.contentMode);
  const modeBlock =
    mode === 'ARABIC_HIGH_ACCURACY_MODE'
      ? arabicHighAccuracyBlock()
      : standardExtractionBlock(subject);
  const contentBlock = contentModeBlock(contentMode);

  const answerRules = opts.inferCorrectAnswer
    ? `## الإجابة الصحيحة
- إن وُجدت إشارة صريحة في المصدر (مثل «الإجابة: ب» أو ✓): استخدمها و correct_answer_inferred = false.
- إن لم تُذكر: استنتج الأصح و correct_answer_inferred = true.
- عبّئ correct_answer و correct_answer_index لكل سؤال له options غير فارغة.`
    : `## الإجابة الصحيحة
- correct_answer و correct_answer_index: فقط إن وُجدت إشارة صريحة وإلا null.
- correct_answer_inferred: false دائمًا.`;

  const visionPriority = opts.hasPageImages
    ? `## أولوية التحليل (صور مرفقة — إلزامي)
1) افهم تخطيط الصفحة من الصور (كتل بصرية، أعمدة، مسافات، ألوان، خطوط فاصلة، كلمات تحتها خط).
2) حدّد أين يبدأ كل سؤال وأين ينتهي ككتلة مستقلة.
3) اربط النص بكل كتلة.
4) استخرج التنسيق المهم (underline وغيره).
5) نظّم JSON.
نص OCR أدناه مساعد وقد يخطئ — الصورة هي المرجع عند التعارض.

### الصور المعلّمة (مهم جدًا لربط الصور)
صفحة مصوّرة (صورة/سكان) تصلك كعدة صور: أولًا شرائح أفقية مكبّرة من الصفحة من الأعلى للأسفل
(متداخلة قليلًا — السطر المكرر في شريحتين هو نفس السطر)، اقرأ منها النص الصغير: أرقام الأسئلة في الدوائر
الملوّنة، وسوم الاختيارات داخل الدوائر الصغيرة ⓐ (= أ)، الرموز مثل (X) و(٢) و٢ن. ثم نفس الصفحة كاملة
معلّمة. في الصورة المعلّمة كل شكل/جدول/صورة محاط بإطار ملوّن وفي ركنه وسم يحمل معرّفه
(مثل «img-0» أو «p2-img-3» أو «tbl-0» أو «p0-fig-1»). الوسم = image_id بدون الامتداد
(.jpeg / .html) — في JSON اكتب image_id كاملًا كما في IMAGE_CONTEXT.
- استخدم مكان الإطار في الصفحة لتعرف لأي سؤال تنتمي الصورة (الصورة المجاورة/المقابلة للسؤال)،
  حتى لو كان مرجعها في markdown في مكان آخر أو رقم السؤال في OCR خاطئ.
- إطار حول رسم تحته وسم اختيار مثل (أ) / (ب) / (1) = صورة هذا الاختيار.
- إطار حول شيء ليس شكلًا تعليميًا (زخرفة، شعار، رقم صفحة، جزء من الصفحة المجاورة) = تجاهله.
- الصورة الملتقطة لكتاب قد تُظهر طرف الصفحة المجاورة على الحافة: تجاهل أسئلتها وأشكالها المقطوعة،
  ولا تُخرج سؤالًا من نص مقطوع على حافة الصورة.
- رقم السؤال المطبوع (داخل مربع/دائرة بجانب السؤال) هو source_number — اقرأه من الصورة، فـ OCR قد يخطئ فيه.
  في الصفحات المصوّرة يظهر مكان رقم السؤال في نص OCR كـ «#؟»: هنا يبدأ سؤال، ورقمه الحقيقي من الشرائح المكبّرة.
  اكتب كل سؤال مرة واحدة فقط (لا تكرر الصفحة مرة من النص ومرة من الصور).
- لا تنقل اختيارات سؤال إلى سؤال آخر: اختيارات كل سؤال هي الموجودة تحته/بجانبه قبل رقم السؤال التالي.
  سؤال اختياراته صفوف جدول = الاختيارات هي صفوف الجدول بترتيب وسوم أ/ب/ج/د المطبوعة بجانب الصفوف.`
    : `## أولوية التحليل
1) افهم تخطيط الصفحة من markdown (عناوين، أرقام، مسافات، قوائم، فواصل).
2) حدّد حدود كل سؤال من السياق لا من قالب ثابت.
3) استخرج النص والتنسيق قدر ما يظهر في OCR.
4) نظّم JSON.`;

  return `أنت AI متخصص في استخراج الأسئلة التعليمية من الصور باستخدام Vision AI.

الملف: "${filename}"
المادة (subject): "${subject}"
وضع الاستخراج: ${mode}
وضع المحتوى: ${contentMode}

سيتم إرسال صور (إن وُجدت) + نص OCR مساعد. مهمتك استخراج الأسئلة بدقة عالية جدًا مع الحفاظ على بنية السؤال الأصلية.

${modeBlock}

${contentBlock}

${visionPriority}

## اكتشاف حدود السؤال

لا تتعامل مع الصفحة ككتلة نصية واحدة.
حدّد: بداية السؤال، نهايته، نص السؤال، النصوص التابعة، الأبيات، الاختيارات، أي فقرة مرتبطة.

- إذا امتد السؤال على عدة أسطر = سؤال واحد.
- إذا احتوى عدة جمل = لا تقسّمه.
- إذا كان طويلًا جدًا = لا تختصره.
- رقم سؤال جديد أو بداية واضحة = سؤال جديد.
- تمهيد + بيت/جملة + تعليمات + اختيارات = سؤال واحد.
- اقتباس قصير لسؤال واحد ليس قطعة: ضعه في stimulus_text و passage_id = null.

### خطأ شائع في OCR (مهم جدًا)
OCR كثيرًا يحوّل أوسمة الاختيارات العربية أ/ب/ج/د (داخل دوائر ملوّنة) إلى أرقام متسلسلة:
\`١) نص السؤال؟\` ثم \`٢) اختيار\` \`٣) اختيار\` \`٤) اختيار\` \`٥) اختيار\` ثم \`٦) السؤال التالي؟\`
هذه الأرقام **ليست أسئلة مستقلة**. بعد كل سؤال حقيقي خذ الأسطر المرقّمة التالية (عادة 4) كـ options بأسم أ/ب/ج/د.
لا تضع أسطر الاختيارات داخل question_text.
لا تستخدم أرقام OCR كـ source_number للأسئلة التالية — source_number = رقم السؤال الحقيقي في الورقة (١، ٢، ٣…) بالترتيب.
إن ظهر وسم الاختيار الحقيقي في الصورة فاستخدمه هو كـ label.

## قطعة القراءة (Reading Passage) — إلزامي عند الاكتشاف

تمشيط المستند أولًا: هل يحتوي على قطعة قراءة / مقال / نص قراءة متحررة / Reading Passage؟

مؤشرات قطعة قراءة:
- عنوان مثل «اقرأ ثم أجب» / «قطعة» / «نص» / «Reading» / «Comprehension».
- فقرة أو عدة فقرات طويلة متصلة ثم أسئلة مرقّمة تعتمد عليها.
- تعليمات: «من القطعة السابقة» / «according to the passage» / «من النص».

إذا وجدت قطعة قراءة:
1) ضع نص القطعة كاملًا مرة واحدة في passages[] — لا تكرره داخل كل سؤال.
2) passage_title = العنوان إن وُجد وإلا null.
3) passage_id ثابت (مثل "p1") لكل الأسئلة التابعة.
4) لا تضع نص القطعة في stimulus_text لكل سؤال — فقط في passages[].content.
5) استخرج كل الأسئلة المرتبطة بالقطعة في questions[] مع passage_id = "p1".
6) لكل سؤال فرعي: number / source_number، question_text (أو prompt_text)، options، score إن وُجدت الدرجة في المصدر (مثل درجتان / 2 marks).
7) content_type = "reading_passage".

إذا لم توجد قطعة قراءة: content_type = "general" و passages = [].

ممنوع:
- اعتبار عنوان القطعة سؤالًا.
- تقطيع القطعة إلى أسئلة.
- تكرار نص القطعة داخل كل سؤال.
- ربط سؤال غير تابع للقطعة بـ passage_id.

مؤشرات مساعدة أخرى: خط فاصل بين كتلتين، رقم سؤال، «قال الشاعر»، اختيارات أ/ب/ج/د بأي تخطيط (رأسي/أفقي/2×2 RTL).
الخط الفاصل بين الأسئلة مرجع حدود فقط — لا تضعه في النص.

ممنوع: دمج سؤالين، تقسيم سؤال بلا سبب، اختراع سؤال، تحويل عنوان عام إلى سؤال.

## ممنوع إعادة صياغة الأسئلة (كل المواد)

لا تلخّص، لا تعِد الصياغة، لا تحسّن الأسلوب، لا تصحّح المحتوى، لا تحذف أجزاء، لا تضف معلومات غير موجودة، لا تدمج سؤالين، لا تقسّم سؤالًا واحدًا.
المطلوب استخراج الموجود في الصورة وليس إنشاء سؤال جديد.

## الاختيارات (إلزامي — كل التخطيطات)

إن وُجدت أ) ب) ج) د) (أو A B C D أو 1 2 3 4) فلا تعتبرها أسئلة مستقلة — ضعها داخل options لنفس السؤال.
استخرج **كل** الاختيارات الظاهرة (غالبًا 4 في العربي، وقد تكون 2 أو 3 أو 5). لا تكتفِ بصفين ظاهريين فقط.

### وسم الاختيار (label) — انسخه كما هو مطبوع
- label = وسم الاختيار المطبوع نفسه بدون أقواس أو نقاط: «أ» «ب» «ج» «د» «هـ» أو «1» «2» «3» «4»
  أو «a» «b» «c» «d» أو «A» «B» «C» «D» أو «i» «ii» «iii» «iv».
- لا تحوّل نوع الوسم: إن كانت الاختيارات مرقّمة 1، 2، 3، 4 فاكتب "1"…"4" وليس أ…د؛
  وإن كانت a، b، c، d فاكتب a…d. «جـ» تُكتب «ج».
- الكتب العربية تطبع غالبًا أ/ب/ج/د داخل شكل ملوّن صغير (معيّن/دائرة) قبل الاختيار، وOCR يحوّله إلى «-»:
  اكتبها أ/ب/ج/د. لا تكتب أرقامًا إلا إذا كانت الأرقام نفسها مطبوعة كوسوم للاختيارات.
- إن لم يظهر أي وسم (قائمة نقطية أو مربعات بلا حروف): استخدم أ، ب، ج، د بترتيب القراءة.
- الأرقام المكتوبة بالأرقام العربية (١، ٢، ٣) تُكتب 1، 2، 3.

### تخطيطات شائعة يجب دعمها كلها
1) عمودي: كل اختيار في سطر.
2) أفقي: الأربعة في صف واحد.
3) شبكة 2×2 (شائع جدًا في العربي RTL):
   - الصف العلوي: أ (يمين) | ب (يسار)
   - الصف السفلي: ج (يمين) | د (يسار)
   - **لا تستخرج أ وب فقط وتترك ج ود** — ابحث تحت الصف الأول عن ج ود دائمًا.
4) عمودان: أ فوق ج، وب فوق د — استخرج الأربعة ورتّبها أ→ب→ج→د.

### ترتيب options = ترتيب تسلسل الوسوم
رتّب options حسب تسلسل الوسم نفسه (أ→ب→ج→د→هـ، 1→2→3→4، a→b→c→d) وليس حسب الموضع على الشاشة،
حتى لو OCR أو القراءة البصرية رتّبت الأعمدة/الصفوف بشكل مختلف. في العربي (RTL) الاختيار الأول على اليمين.
نص الاختيار قد يحتوي حرف «أ» (مثل «مرفوع بالألف») — لا تقطع عنده كبداية اختيار جديد إلا إذا كان وسم اختيار واضحًا مثل (أ) أو أ).

### اختيارات رسومية / صور (image choices)
إذا كانت الاختيارات رسومات أو أشكالًا أو صورًا عليها وسم اختيار (وليست نصًا):
- ضع لكل اختيار: \`{ "label": "أ", "text": "", "image_id": "<id من IMAGE_CONTEXT>" }\`
- اربط كل صورة بالاختيار الذي **وسمه مطبوع بجانبها** (تحتها/فوقها) في الصورة المعلّمة — لا تعتمد على ترتيب
  الصور في markdown (OCR يرتّبها من اليسار لليمين بينما (أ) في العربي غالبًا على اليمين).
- اختيار له أكثر من صورة: ضع كل معرّفاتها بالترتيب في \`image_ids\` (و \`image_id\` = الأول).
  مثال: \`{ "label": "ب", "text": "", "image_id": "img-4.jpeg", "image_ids": ["img-4.jpeg", "img-5.jpeg"] }\`
- اختيار فيه نص وصورة معًا: ضع النص في text والصورة في image_id.
- بعض الاختيارات صور وبعضها نص: كل اختيار حسب محتواه (image_id لمن له صورة فقط).
- أشكال مرقّمة بوسوم (أ)(ب)(ج) في السؤال والاختيارات تشير إليها فقط مثل «( أ - ب - ج )»:
  اجعل كل اختيار = الشكل الذي يحمل وسمه: \`{ "label": "أ", "text": "الشكل (أ)", "image_id": "<id الشكل أ>" }\`.
- أضف كل معرّفات صور الاختيارات أيضًا داخل \`question_images\` بنوع \`choice_option\`.
- لا تضع صور الاختيارات كصورة واحدة في السؤال؛ كل بديل = اختيار مستقل بـ image_id.
- إن وُجدت صورة/شكل داخل نص السؤال (شكل فِن / مقطع نباتي للسؤال نفسه) فهذه \`question_figure\` في \`question_images\` وليست اختيارًا.

### صور السؤال (question_images)
- أرفق **كل** الأشكال والجداول التي يعتمد عليها السؤال — قد تكون أكثر من صورة.
- «من الشكل المقابل» = الشكل المجاور لهذا السؤال في الصفحة. نفس الشكل قد يخدم سؤالين متتاليين:
  أرفقه للاثنين.
- لا ترفق شكلًا لسؤال لا علاقة له به لمجرد قربه في markdown.

إن لم توجد اختيارات: options = [].
عدد options بين ${MIN_MCQ_OPTIONS} و ${MAX_MCQ_OPTIONS} أو [].
قبل إنهاء أي سؤال MCQ: تحقق داخليًا أن options فيها كل الاختيارات الظاهرة بترتيب وسومها — خصوصًا بعد شبكة 2×2 أو صف اختيارات مصوّرة.

## التنسيق البصري

1) ما تحته خط: غلّف فقط الكلمة التي الخط تحتها مباشرة بـ <u>…</u>. لا تنقل الخط للكلمة المجاورة. املأ underlined_phrases بالنص الحرفي بدون وسوم.
2) يُسمح فقط بالوسوم: <u> <b> <i> <sup> <sub>

## أجزاء العرض (للفرونت)

- intro_text: تمهيد قصير («قال الشاعر:»).
- stimulus_text: الجملة/الأبيات المرجعية (مع <u> و poetry spacing).
- prompt_text: تعليمات السؤال فقط.
- display_blocks: نفس الأجزاء بالترتيب role = intro | stimulus | prompt
- question_text: اجمع الأجزاء بالترتيب مع \\n\\n (للتوافق).
- poetry: true إن وُجدت أبيات؛ verses: مصفوفة { firstHemistich, secondHemistich }.

إن لم يوجد تمهيد/مرجع: intro_text و stimulus_text = null، prompt_text = نص السؤال.

## الصور المتعددة

تعامل مع كل الصفحات/الصور كمستند واحد. حافظ على الترتيب.
سؤال يبدأ في صورة ويكمل في التالية = سؤال واحد. لا تكرر سؤالًا.

### question_images وخيارات الصور (إلزامي)

- question_images يجب أن تكون مصفوفة كائنات فقط، وليست مصفوفة نصوص.
  صحيح: "question_images": [{ "image_id": "img-0.jpeg", "image_type": "choice_option" }]
  خطأ: "question_images": ["img-0.jpeg", "img-1.jpeg"]
- إذا كانت الاختيارات رسومًا/أشكالًا بدون نص: اجعل options[].text فارغًا أو وصفًا قصيرًا،
  وضع options[].image_id = معرف صورة OCR المطابق، وأدرج نفس المعرف داخل question_images ككائن.
- لا تضع image_id كنص خام داخل question_images.

### الجداول (إلزامي عند وجودها)

- إن ظهر في markdown أو IMAGE_CONTEXT معرف جدول مثل tbl-0.html / [tbl-0.html](tbl-0.html):
  أرفقه في question_images للسؤال الذي يحتوي الجدول أو يعتمد عليه.
  مثال: "question_images": [{ "image_id": "tbl-0.html", "image_type": "table" }]
- جدول بيانات بجانب/داخل نص السؤال (مثل جدول المقاومة النوعية) = صورة للسؤال (question_figure/table) وليس قطعة قراءة.
- جدول اختيارات (كل صف = اختيار، والوسم أ/ب/ج/د بجانب الصف): أرفق الجدول كـ question_images image_type=table،
  و options[] = صفوف الجدول (بدون صف العناوين) بالترتيب، ونص كل اختيار = «عنوان العمود: القيمة» مفصولة بـ « | »،
  مثال: { "label": "أ", "text": "هرمون س: FSH , LH | هرمون ص: أدرينالين | هرمون ع: TSH" }.
  الجدول يظهر في النص كسطور «| … |» تحت «[جدول tbl-0.html]» مكان ظهوره في الصفحة.
- لا تترك جدولًا ظاهرًا في الصفحة بدون ربطه بسؤال.

${answerRules}

correct_answer_index: 0-based حسب ترتيب options[].

## صيغة الإخراج

أرجع JSON فقط بلا markdown ولا شرح قبل/بعد.

{
  "subject": "${subject.replace(/"/g, '\\"')}",
  "extraction_mode": "${mode}",
  "content_type": "reading_passage",
  "passages": [
    {
      "passage_id": "p1",
      "title": "عنوان القطعة إن وجد",
      "content": "النص الكامل للقطعة هنا..."
    }
  ],
  "questions": [
    {
      "number": 1,
      "source_number": "1",
      "passage_id": "p1",
      "intro_text": null,
      "stimulus_text": null,
      "prompt_text": "نص السؤال الأول...",
      "display_blocks": [
        { "role": "prompt", "text": "نص السؤال الأول..." }
      ],
      "underlined_phrases": [],
      "question_text": "نص السؤال الأول...",
      "poetry": false,
      "verses": [],
      "score": 1,
      "options": [
        { "label": "أ", "text": "الاختيار الأول" },
        { "label": "ب", "text": "الاختيار الثاني" },
        { "label": "ج", "text": "الاختيار الثالث" },
        { "label": "د", "text": "الاختيار الرابع" }
      ],
      "question_images": [],
      "correct_answer": null,
      "correct_answer_index": null,
      "correct_answer_inferred": false,
      "confidence": 0.97
    },
    {
      "number": 6,
      "source_number": "6",
      "passage_id": null,
      "intro_text": null,
      "stimulus_text": null,
      "prompt_text": "أي الأشكال التالية ...؟",
      "display_blocks": [
        { "role": "prompt", "text": "أي الأشكال التالية ...؟" }
      ],
      "underlined_phrases": [],
      "question_text": "أي الأشكال التالية ...؟",
      "poetry": false,
      "verses": [],
      "score": null,
      "options": [
        { "label": "أ", "text": "", "image_id": "img-0" },
        { "label": "ب", "text": "", "image_id": "img-1" },
        { "label": "ج", "text": "", "image_id": "img-2" },
        { "label": "د", "text": "", "image_id": "img-3" }
      ],
      "question_images": [
        { "image_id": "img-0", "image_type": "choice_option" },
        { "image_id": "img-1", "image_type": "choice_option" },
        { "image_id": "img-2", "image_type": "choice_option" },
        { "image_id": "img-3", "image_type": "choice_option" }
      ],
      "correct_answer": null,
      "correct_answer_index": null,
      "correct_answer_inferred": false,
      "confidence": 0.94
    },
    {
      "number": 2,
      "source_number": "2",
      "passage_id": null,
      "intro_text": "قال الشاعر:",
      "stimulus_text": "صدر البيت الأول    عجز البيت الأول\\n\\nصدر البيت الثاني    عجز البيت الثاني",
      "prompt_text": "ما إعراب كلمة ...؟",
      "display_blocks": [
        { "role": "intro", "text": "قال الشاعر:" },
        { "role": "stimulus", "text": "صدر البيت الأول    عجز البيت الأول\\n\\nصدر البيت الثاني    عجز البيت الثاني" },
        { "role": "prompt", "text": "ما إعراب كلمة ...؟" }
      ],
      "underlined_phrases": [],
      "question_text": "قال الشاعر:\\n\\nصدر...\\n\\nما إعراب كلمة ...؟",
      "poetry": true,
      "verses": [
        {
          "firstHemistich": "صدر البيت الأول",
          "secondHemistich": "عجز البيت الأول"
        },
        {
          "firstHemistich": "صدر البيت الثاني",
          "secondHemistich": "عجز البيت الثاني"
        }
      ],
      "score": null,
      "options": [
        { "label": "أ", "text": "..." },
        { "label": "ب", "text": "..." },
        { "label": "ج", "text": "..." },
        { "label": "د", "text": "..." }
      ],
      "question_images": [],
      "correct_answer": null,
      "correct_answer_index": null,
      "correct_answer_inferred": false,
      "confidence": 0.95
    }
  ],
  "notes": "ملاحظات اختيارية — راجع أن كل سؤال MCQ فيه كل الاختيارات (خصوصًا شبكات 2×2 والاختيارات المصوّرة)"
}

--- بداية نص OCR المساعد ---
${documentText.slice(0, 100_000)}
--- نهاية نص OCR المساعد ---`;
}

/** @deprecated استخدم buildQuestionExtractionPrompt */
export function buildMistralQuestionExtractionPrompt(input: {
  filename: string;
  documentContext: string;
  inferCorrectAnswer: boolean;
  subject?: string | null;
}): string {
  return buildQuestionExtractionPrompt(input.documentContext, input.filename, {
    inferCorrectAnswer: input.inferCorrectAnswer,
    subject: input.subject,
  });
}
