// The keychain in Arabic: Modern Standard Arabic for a user interface, clear and neutral, no
// dialect. Imperatives in the masculine singular, as Arabic interfaces address the reader; no
// exclamation marks and no blame on the reader. The idea is translated, not the word
// (skills/build-on-kamui/references/vocabulary.md): this device's key is مفتاح هذا الجهاز, a passkey
// is مفتاح المرور, a session is جلسة, a guardian is وصي (أوصياء), an owner is مالك, a wallet is
// محفظة, a fee is رسوم. Kamui, Starknet, Google and Apple stay in Latin letters. Every key is en.ts's.
//
// Arabic is written right to left. A value passed in is already isolated (src/bidi.ts), so an
// address or an amount keeps its own direction wherever it sits in the sentence.
//
// Counted words follow Arabic's plural forms (one, two, a few, many) through Intl.PluralRules.
// Where a sentence embeds a count that is already written out, it is phrased so that nothing else
// has to agree with the number.
import type { Strings } from './strings';

const plural = new Intl.PluralRules('ar');

/** The noun for a count: [one, two, three to ten, eleven and up (and zero)]. */
const counted = (count: number, n: string, forms: [string, string, string, string]) => {
  const form = plural.select(count);
  const word = form === 'one' ? forms[0] : form === 'two' ? forms[1] : form === 'few' ? forms[2] : forms[3];
  return `${n} ${word}`;
};

export const ar: Strings = {
  // ui.ts
  networkMainnet: 'Starknet mainnet',
  networkSepolia: 'Starknet Sepolia (شبكة اختبار)',
  networkOther: (chainId: string) => `Starknet (${chainId})`,
  transactionWord: 'المعاملة',
  copy: 'نسخ',
  addressCopied: 'تم نسخ العنوان.',
  details: 'التفاصيل',
  confirm: 'تأكيد',
  cancel: 'إلغاء',
  kindDeviceKey: 'مفتاح جهاز',
  kindPasskey: 'مفتاح مرور',
  kindStarknetWallet: 'محفظة Starknet',
  kindEthereumWallet: 'محفظة Ethereum',
  kindUnknown: 'جهة توقيع غير معروفة',

  // request.ts, main.ts, context.ts
  backToSite: (host: string) => `العودة إلى ${host}`,
  loading: 'جارٍ التحميل…',
  deviceLostAccess: 'لم يعد لهذا الجهاز وصول إلى حسابك. سجّل الدخول مرة أخرى لإضافته من جديد.',
  passkeyNoLongerOwner: 'لم يعد مفتاح المرور هذا مالكًا لحسابك. سجّل الدخول بطريقة أخرى، أو بمفتاح مرور لا يزال مالكًا.',
  signInCancelled: 'تم إلغاء تسجيل الدخول',
  somethingWentWrong: 'حدث خطأ ما',
  goBackToSite: 'العودة إلى الموقع',
  startAgain: 'البدء من جديد',
  reload: 'إعادة التحميل',
  googleOrApple: 'Google أو Apple',

  // time.ts
  now: 'الآن',
  inMinutes: (count: number, n: string) => `بعد ${counted(count, n, ['دقيقة', 'دقيقتين', 'دقائق', 'دقيقة'])}`,
  inHours: (count: number, n: string) => `بعد ${counted(count, n, ['ساعة', 'ساعتين', 'ساعات', 'ساعة'])}`,
  inDays: (count: number, n: string) => `بعد ${counted(count, n, ['يوم', 'يومين', 'أيام', 'يومًا'])}`,
  momentWithTime: (relative: string, time: string) => `${relative} (${time})`,
  oneHour: 'ساعة',
  oneMinute: 'دقيقة',
  days: (count: number, n: string) => counted(count, n, ['يوم', 'يومان', 'أيام', 'يومًا']),
  hours: (count: number, n: string) => counted(count, n, ['ساعة', 'ساعتان', 'ساعات', 'ساعة']),
  minutes: (count: number, n: string) => counted(count, n, ['دقيقة', 'دقيقتان', 'دقائق', 'دقيقة']),
  dayAtTime: (day: string, time: string) => `${day} الساعة ${time}`,
  seconds: (count: number, n: string) => counted(count, n, ['ثانية', 'ثانيتان', 'ثوانٍ', 'ثانية']),
  elapsedSeconds: (s: string) => `${s} ث`,
  elapsedMinutesSeconds: (min: string, s: string) => `${min} د ${s} ث`,
  elapsedMinutes: (min: string) => `${min} د`,
  elapsedHoursMinutes: (h: string, min: string) => `${h} س ${min} د`,
  elapsedHours: (h: string) => `${h} س`,
  sessionCount: (count: number, n: string) => counted(count, n, ['جلسة', 'جلستان', 'جلسات', 'جلسة']),
  permissionCount: (count: number, n: string) => counted(count, n, ['إذن', 'إذنان', 'أذونات', 'إذنًا']),
  guardianCount: (count: number, n: string) => counted(count, n, ['وصي', 'وصيان', 'أوصياء', 'وصيًا']),

  // tokens.ts, presets.ts
  tokenUnidentified: 'غير معروف',
  amountUnlimited: 'مبلغ غير محدود',
  amountUnlimitedOf: (symbol: string) => `مبلغ غير محدود من ${symbol}`,
  amountUnits: (amount: string) => `${amount} من الوحدات`,
  amountEvery: (amount: string, period: string) => `${amount} كل ${period}`,
  tokenCaution:
    'لم يتمكن Kamui من التعرف على هذا الرمز المميز، لذا يظهر المبلغ بأصغر وحدة له، وقد يكون أكبر أو أصغر بكثير مما يبدو.',
  limitUntil: 'حتى',
  limitUntilExpired: (time: string) => `${time} (انتهت صلاحيتها)`,
  limitUntilIn: (time: string, relative: string) => `${time} (${relative})`,
  limitTransactions: 'المعاملات',
  limitTransactionsSponsored: (calls: string) => `بحد أقصى ${calls}، يدفعها Kamui كلها`,
  limitTransactionsBoth: (calls: string) => `بحد أقصى ${calls} يدفعها Kamui، و${calls} يدفعها حسابك`,
  limitFees: 'الرسوم من حسابك',
  limitFeesNone: 'لا شيء: يدفع Kamui رسوم كل معاملة',
  limitFeesAtMost: (amount: string) => `بحد أقصى ${amount} لكل معاملة`,
  columnToken: 'الرمز المميز',
  columnPerCall: 'لكل استدعاء',
  columnPerPeriod: 'لكل فترة',
  columnContract: 'العقد',
  columnFunction: 'الدالة',
  columnWhatItDoes: 'ما الذي تفعله',
  unnamedContract: 'عقد بلا اسم',
  notInReviewedPreset: 'ليس ضمن الوصف المُراجَع.',

  // explain.ts
  tryLater: 'حاول مرة أخرى بعد بضع دقائق.',
  tryAgainLater: 'حاول مرة أخرى لاحقًا.',
  tryAgainWhen: (when: string) => `حاول مرة أخرى ${when}.`,
  serviceSilent:
    'لم تُجب خدمة Kamui. ربما أُرسل الطلب وربما لم يُرسل: انتظر قليلًا، ثم أعد تحميل الصفحة وتحقق قبل المحاولة مرة أخرى.',
  signatureRefused:
    'لم يقبل حسابك توقيع هذا الجهاز. إذا غيّرت حسابك من جهاز آخر، فأعد تحميل هذه الصفحة وحاول مرة أخرى؛ وإلا فسجّل الدخول من جديد.',
  alreadySent: 'أُرسل هذا الطلب مرة من قبل. أعد تحميل الصفحة لترى هل تمّ قبل أن تحاول مرة أخرى.',
  cannotRead: 'لم تتمكن خدمة Kamui من قراءة ما أرسلته هذه الصفحة. أعد تحميل الصفحة وحاول مرة أخرى.',
  outOfDate: 'أعد تحميل الصفحة؛ وإذا تكرر ذلك، فهذا الموقع قديم.',
  capKamuiPaid: 'دفع Kamui ثمن أكبر عدد يستطيعه من المعاملات حاليًا.',
  capAccountPaid: 'دفع Kamui ثمن أكبر عدد يسمح به من معاملات حسابك حاليًا.',
  capNftPaid: 'لم يُرسل أي شيء. دفع Kamui ثمن أكبر عدد يستطيعه من عمليات إرسال NFT اليوم. حاول مرة أخرى غدًا.',
  capAccountNftPaid:
    'لم يُرسل أي شيء. دفع Kamui ثمن أكبر عدد يسمح به في اليوم من عمليات إرسال NFT من حسابك. حاول مرة أخرى غدًا.',
  payFeeQuestion: (about: string, most: string) =>
    `أو ادفع رسوم الشبكة بنفسك الآن من حسابك: نحو ${about}، ولن تتجاوز ${most} أبدًا.`,
  yesPayFee: (most: string) => `دفع ${most} كحد أقصى`,
  payingFee: 'جارٍ الإرسال، والرسوم يدفعها حسابك…',
  payFeeTooLate: 'تأخر الرد أكثر من اللازم. لم يُرسل أي شيء ولم تدفع شيئًا. حاول مرة أخرى.',
  payFeeUncertain:
    'لم يؤكد Starknet أنه استلم المعاملة. قد تتم مع ذلك: انتظر قليلًا، ثم أعد تحميل الصفحة وتحقق قبل المحاولة مرة أخرى.',
  capDeploy: 'أنشأ Kamui أكبر عدد يستطيعه من الحسابات حاليًا. حاول مرة أخرى بعد ساعة.',
  deployDisabled: 'لا ينشئ Kamui حسابات جديدة الآن. حاول مرة أخرى لاحقًا.',
  keyNotInRegistry:
    'لا يستطيع Kamui إنشاء حسابك بعد: تستخدم خدمة تسجيل الدخول لديك مفتاحًا جديدًا لم يسجّله Kamui. لم يُنشأ أي شيء. حاول مرة أخرى لاحقًا.',
  payingPaused: 'أوقف Kamui دفع رسوم المعاملات مؤقتًا. حاول مرة أخرى لاحقًا.',
  feesTooHigh: 'رسوم Starknet الآن أعلى مما يدفعه Kamui لمعاملة واحدة. حاول مرة أخرى عندما تهدأ Starknet.',
  notReadyToPay: 'خدمة Kamui ليست جاهزة لدفع رسوم المعاملات الآن. لم يُرسل أي شيء.',
  notReadyToAddDevices: 'خدمة Kamui ليست جاهزة لإضافة الأجهزة الآن. لم يُرسل أي شيء.',
  refusedAsSent:
    'رفضت خدمة Kamui دفع رسوم هذه المعاملة بالشكل الذي أُرسلت به. لم يُرسل أي شيء. أعد تحميل الصفحة وحاول مرة أخرى.',
  wrongClass:
    'يعمل حسابك بإصدار من Kamui غير إصدار هذا الموقع، لذا لا يستطيع هذا الموقع التصرف نيابة عنه. استخدم الموقع المخصص لإصدار حسابك.',
  accountNotDeployed:
    'حسابك غير موجود على Starknet بعد، لذا لا يمكن إرسال أي شيء منه. إذا أنشأته للتو، فانتظر دقيقة ثم أعد تحميل الصفحة.',
  callNotSponsored:
    'لا يدفع Kamui رسوم هذا النوع من المعاملات لهذا الموقع. على الموقع أن يدفعها، أو أن يطلب من Kamui السماح بها.',
  appNotSetUp: 'لم يُعَدّ هذا الموقع ليدفع Kamui رسوم معاملاته. أخبر الموقع بذلك؛ لم يُرسل أي شيء.',
  presetsUnavailable: 'لم تتمكن خدمة Kamui من تحميل أوصاف المواقع المُراجَعة.',
  rateLimited: 'وصل إلى Kamui عدد كبير جدًا من الطلبات في وقت قصير. انتظر دقيقة وحاول مرة أخرى.',
  rpcError:
    'رفض حسابك أو Starknet هذا التغيير، فلم يتغير شيء. إذا غيّر جهاز آخر حسابك في هذه الأثناء، فأعد تحميل الصفحة وحاول مرة أخرى.',
  internalFailure: 'حدث عطل داخل خدمة Kamui.',
  notOffered: 'طلبت هذه الصفحة من خدمة Kamui شيئًا لا تقدّمه.',
  walletCallNotAllowed: 'لا يدفع Kamui إلا رسوم التغييرات على حسابك أنت، وكان هذا شيئًا آخر. لم يُرسل أي شيء.',
  walletOutsideWindow:
    'استغرق هذا الطلب وقتًا طويلًا للوصول إلى Kamui وانتهت صلاحيته. تأكد من أن ساعة هذا الجهاز مضبوطة، وحاول مرة أخرى.',
  walletChainMismatch: 'تتصل خدمة Kamui بشبكة Starknet غير شبكة هذا الموقع. لم يُرسل أي شيء.',
  walletSubmissionUncertain:
    'أرسل Kamui المعاملة لكنه لم يتلقَّ إيصالها. انتظر قليلًا ثم أعد تحميل الصفحة لترى هل تمّت قبل أن تحاول مرة أخرى.',
  sweepToken:
    'لا ينقل Kamui إلا الرموز المميزة التي يدرجها (STRK وETH وأي رمز أضافه مشغّله)، وقد ذكرت هذه المعاملة رمزًا آخر. لم يُرسل أي شيء.',
  sweepFromCurrentClass: 'يعمل حسابك بالإصدار الحالي من Kamui بالفعل، فلا يوجد ما يُنقل منه. لم يُرسل أي شيء.',
  sweepRecipient:
    'لا يدفع Kamui رسوم نقل الأموال إلا إلى حسابك الجديد أنت، وقد أرسلتها هذه المعاملة إلى مكان آخر. لم يُرسل أي شيء.',
  sweepRecipientNotDeployed:
    'حسابك الجديد غير موجود على Starknet بعد، لذا لا يمكن نقل أي شيء إليه. أنشئه أولًا، ثم حاول مرة أخرى.',
  legacyClassNotDeployable:
    'يعمل هذا الحساب بإصدار أقدم من Kamui، ولم تعد الحسابات من هذا الإصدار تُنشأ. سجّل الدخول إلى الحساب الذي لديك، أو أنشئ حسابًا بالإصدار الحالي.',
  // Sending an NFT, paid by Kamui
  nftNotListed:
    'لا يدفع Kamui رسوم إرسال رموز NFT إلا من المجموعات التي يدرجها، وهذه ليست في قائمته الآن. لم يُرسل أي شيء.',
  // Upgrading the account, paid by Kamui
  upgradesDisabled: 'لا يدفع Kamui رسوم ترقية الحسابات على هذه الشبكة الآن. لم يُرسل أي شيء.',
  upgradeRefused: 'لا يمكن ترقية حسابك إلى هذا الإصدار. يبقى على إصداره الحالي.',
  upgradeNotPending: 'لم تعد هذه الترقية مفتوحة. أعد تحميل الصفحة.',
  tokenExpired: 'استغرق تسجيل دخولك وقتًا طويلًا وانتهت صلاحيته. سجّل الدخول مرة أخرى.',
  tokenTooOld: 'تسجيل دخولك قديم جدًا ولا يمكن استخدامه. سجّل الدخول مرة أخرى.',
  tokenNotYetValid: 'تعذّر التحقق من تسجيل دخولك لأن ساعة هذا الجهاز تبدو خاطئة. تحقق من الوقت، ثم سجّل الدخول مرة أخرى.',
  earlierSignInProcessing:
    'لا يزال Kamui يعالج تسجيل دخول سابقًا إلى حسابك. قد يستغرق ذلك 10 دقائق أو أكثر. حاول تسجيل الدخول مرة أخرى لاحقًا.',
  jobConflict: 'لم يتمكن Kamui من مطابقة هذا الطلب مع تسجيل دخولك. سجّل الدخول مرة أخرى.',
  recoveryInterrupted: 'توقفت إضافة هذا الجهاز من جهة Kamui. سجّل الدخول مرة أخرى.',
  recoverySuperseded: 'حلّ تسجيل دخول آخر محل هذا التسجيل. سجّل الدخول مرة أخرى.',
  recoveryReverted:
    'رفضت Starknet إضافة هذا الجهاز إلى حسابك. سجّل الدخول مرة أخرى؛ وإذا تكرر ذلك مرتين، فربما تغيّر حسابك في هذه الأثناء.',
  recoveryJobNotFound:
    'فقد Kamui أثر تسجيل الدخول هذا. ربما اكتمل مع ذلك: أعد تحميل الصفحة، ولا تسجّل الدخول مرة أخرى إلا إذا لم يكن هذا الجهاز مسجَّل الدخول.',
  couldNotVerifySignIn: 'لم يتمكن Kamui من التحقق من تسجيل دخولك. سجّل الدخول مرة أخرى.',
  recoveryInvalidProof:
    'لم تقبل Starknet تحقق Kamui من تسجيل دخولك، لذلك لم تتم إضافة هذا الجهاز. قد تكون المشكلة من جانب Kamui: إذا فشل تسجيل الدخول مرة أخرى أيضًا، فحاول لاحقًا.',
  proofTooRecent: 'لم يتمكن Kamui من التحقق من تسجيل دخولك بعد. انتظر دقيقة، ثم سجّل الدخول مرة أخرى.',
  recoveryJobsFull: 'Kamui مشغول الآن بإضافة أجهزة أخرى.',
  cannotSignInHere: 'لا يستطيع هذا الموقع تسجيل الدخول إلى خدمة Kamui لهذه الشبكة.',
  issuerNotAccepted: 'جاء تسجيل الدخول هذا من خدمة لا يقبلها Kamui هنا. سجّل الدخول بالأزرار الموجودة في هذه الصفحة.',
  wrongAudience: 'أُجري تسجيل الدخول هذا لموقع آخر. سجّل الدخول بالأزرار الموجودة في هذه الصفحة.',
  badJwt: 'لم يتمكن Kamui من قراءة تسجيل دخولك.',
  unknownKid: 'لم يتمكن Kamui من التحقق من تسجيل الدخول الذي أجابت به خدمة تسجيل الدخول لديك.',
  jwksUnavailable: 'لم يتمكن Kamui من الوصول إلى خدمة تسجيل الدخول لديك للتحقق من تسجيل دخولك.',
  originNotAllowed: 'لا يُسمح لهذا الموقع باستخدام خدمة تسجيل الدخول في Kamui.',
  guardianRefused:
    'رفض حسابك خطوة الاستعادة هذه، فلم يُرسل أي شيء. الأسباب المعتادة: بدأت استعادة قبل أقل من 12 ساعة، أو لم تنتهِ فترة الانتظار بعد، أو تغيّر الحساب منذ موافقة الأوصياء.',
  guardianRelayPending: 'لا يزال Kamui يرسل طلبًا سابقًا لهذه الاستعادة. انتظر دقيقة، ثم تحقق مرة أخرى.',
  guardianStateUnreadable: 'لم يتمكن Kamui من قراءة حسابك على Starknet. لم يُرسل أي شيء.',
  revertInvalidSession:
    'لم يعد حسابك يقبل هذه الجلسة: انتهت صلاحيتها، أو أُلغيت، أو انتهت عندما تغيّر أحد المالكين. اتصل بالموقع مرة أخرى.',
  revertExpired: 'انتهت صلاحية هذا الطلب قبل أن تنفّذه Starknet. حاول مرة أخرى.',
  revertNotYetValid: 'هذا الطلب غير صالح بعد. تأكد من أن ساعة هذا الجهاز مضبوطة، وحاول مرة أخرى.',
  revertAlreadyOwner: 'هذا المفتاح مالك لحسابك بالفعل.',
  revertOwnerIsGuardian: 'هذه المحفظة وصي على حسابك، ولا يمكن للوصي أن يكون مالكًا أيضًا. أزلها من الأوصياء أولًا.',
  revertGuardianIsOwner: 'هذه المحفظة مالك لحسابك، ولا يمكن للمالك أن يكون وصيًا أيضًا.',
  revertAlreadyGuardian: 'هذه المحفظة وصي على حسابك بالفعل.',
  revertLastOwner: 'يجب أن يبقى لحسابك مالك واحد على الأقل، لذا لا يمكن إزالة هذا المالك.',
  revertOwnersFull: 'لدى حسابك بالفعل أكبر عدد ممكن من المالكين. أزل أحدهم أولًا.',
  revertGuardiansFull: 'لدى حسابك بالفعل أكبر عدد ممكن من الأوصياء. أزل أحدهم أولًا.',
  revertNotOwner: 'لم يعد هذا المفتاح مالكًا لحسابك. أعد تحميل الصفحة.',
  revertTooSoon: 'بدأت استعادة لهذا الحساب قبل أقل من 12 ساعة. انتظر قبل أن تبدأ استعادة أخرى.',
  revertLastGuardian: 'هذا آخر وصي لديك، لذا تستغرق إزالته 48 ساعة من وقت اقتراحها. حاول مرة أخرى عندها.',
  revertGuardiansChanged: 'تغيّر أوصياؤك منذ اقتراح هذا، لذا لم يعد إكماله ممكنًا. اقترحه من جديد.',
  revertNotReady: 'لم تنتهِ فترة الانتظار على Starknet بعد. حاول مرة أخرى بعد بضع دقائق.',
  revertStateChanged: 'تغيّر حسابك منذ اقتراح هذا التغيير، فلم يعد بالإمكان إكماله. اقترحه مرة أخرى.',
  revertRecoveryPending: 'توجد استعادة جارية لهذا الحساب بالفعل.',
  revertBadApprovals: 'لم يقبل حسابك موافقات الأوصياء. اطلب منهم الموافقة مرة أخرى.',
  revertWindowClosed: 'انتهى الوقت المتاح لإكمال هذه الاستعادة.',
  revertNotExpired: 'لم تنتهِ صلاحية هذه الاستعادة بعد، لذا لا يمكن مسحها.',
  revertNoRecovery: 'لا توجد استعادة جارية على هذا الحساب. أعد تحميل الصفحة.',
  revertThreshold: 'رفض حسابك هذا العدد من الأوصياء. أعد تحميل الصفحة وراجع الأوصياء مرة أخرى.',
  revertProposalExpired: 'انتهت صلاحية هذا الاقتراح قبل إكماله. اقترحه مرة أخرى.',
  revertProposalClosed: 'لم يعد هذا الاقتراح مفتوحًا. أعد تحميل الصفحة.',
  revertAlreadyProposed: 'هذا التغيير مقترح بالفعل. أعد تحميل الصفحة.',
  revertSpendingLimit: 'رفض حسابك هذا لأنه يتجاوز حد إنفاق.',
  revertSession: 'رفض حسابك هذا التغيير على جلسة.',
  provingCancelled: 'أوقفت تسجيل الدخول قبل أن ينتهي. لم يتغير شيء؛ سجّل الدخول مرة أخرى متى شئت.',
  provingTimedOut:
    'استغرق التحقق من تسجيل دخولك في هذا المتصفح وقتًا طويلًا فتم إيقافه. سجّل الدخول مرة أخرى؛ يعمل ذلك أفضل على كمبيوتر مع ذاكرة متاحة.',
  provingOutOfMemory:
    'نفدت ذاكرة هذا الجهاز أثناء التحقق من تسجيل دخولك، فتوقف التحقق. لم يُضف هذا الجهاز إلى حسابك. أغلق علامات التبويب والتطبيقات الأخرى وسجّل الدخول مرة أخرى، أو سجّل الدخول على كمبيوتر.',
  provingSignInStale:
    'تغيّر حسابك بعد أن بدأت تسجيل الدخول هذا، فلم يعد من الممكن استخدامه. لم يُضف هذا الجهاز إلى حسابك. سجّل الدخول مرة أخرى.',
  provingFailed:
    'لم يتمكن Kamui من التحقق من تسجيل دخولك في هذا المتصفح. سجّل الدخول مرة أخرى؛ يعمل ذلك أفضل على كمبيوتر مع ذاكرة متاحة.',
  provingTokenTooShort: 'ستنتهي صلاحية تسجيل دخولك قبل أن يتمكن Kamui من التحقق منه. سجّل الدخول مرة أخرى.',
  provingNeedsDesktop:
    'يعمل تسجيل الدخول على جهاز جديد في إصدار حديث من Chrome أو Edge أو Firefox أو Safari على كمبيوتر بذاكرة لا تقل عن 8 GB. افتح هذه الصفحة هناك، أو سجّل الدخول بمفتاح مرور أضفته من قبل.',
  provingNotSetUp:
    'لا يستطيع هذا الموقع إضافة أجهزة جديدة الآن: فهو غير مُعَدّ للتحقق من تسجيلات الدخول. أخبر الموقع بذلك.',
  passkeyCancelled: 'ألغيت العملية، أو انتهت مهلة طلب مفتاح المرور. حاول مرة أخرى عندما تكون مستعدًا.',
  passkeyInterrupted: 'توقف طلب مفتاح المرور. حاول مرة أخرى.',
  passkeyAlreadyRegistered: 'مفتاح المرور هذا مسجّل بالفعل على هذا الجهاز لحسابك. لم يُضف أي شيء.',
  passkeyNotAllowedHere:
    'لا يسمح هذا المتصفح بمفاتيح المرور لهذا الموقع من هنا. افتح Kamui في علامة تبويب مستقلة وحاول مرة أخرى.',
  passkeyUnsupported:
    'لا يستطيع هذا المتصفح أو الجهاز إنشاء نوع مفتاح المرور الذي يحتاجه Kamui. جرّب جهازًا آخر أو مفتاح أمان، أو مدير كلمات مرور يزامن مفاتيح المرور.',
  storageFull:
    'لم تعد في هذا المتصفح مساحة لتخزين بيانات Kamui. أفرغ بعض المساحة، أو اسمح ببيانات الموقع لهذا الموقع، وحاول مرة أخرى.',
  deviceFailed: 'تعطّل جهازك أو مفتاح الأمان دون ذكر السبب. حاول مرة أخرى.',
  accountRefusedTransaction:
    'رفض حسابك هذه المعاملة، فلم يتغير شيء. إذا غيّر جهاز آخر حسابك في هذه الأثناء، فأعد تحميل الصفحة وحاول مرة أخرى.',
  serviceRefused: 'رفضت خدمة Kamui هذا الطلب. أعد تحميل الصفحة وحاول مرة أخرى.',
  cannotPayForThis: 'طلبت هذه الصفحة من Kamui أن يدفع ثمن شيء لا يستطيع دفعه.',
  refusedToSend: 'رفضت خدمة Kamui إرسال هذا.',
  addingTooLong:
    'تستغرق خدمة Kamui وقتًا طويلًا لإضافة هذا الجهاز. ربما تكتمل الإضافة مع ذلك: انتظر بضع دقائق، ثم أعد تحميل الصفحة قبل أن تسجّل الدخول مرة أخرى.',
  addingUnreachable:
    'تعذّر الوصول إلى خدمة Kamui. ربما تكتمل إضافة هذا الجهاز مع ذلك: انتظر بضع دقائق، ثم أعد تحميل الصفحة قبل أن تسجّل الدخول مرة أخرى.',
  unreadableAnswer: 'أجابت خدمة Kamui بطريقة لم تتمكن هذه الصفحة من قراءتها.',
  addingSilent:
    'لم تُجب خدمة Kamui. ربما تكتمل إضافة هذا الجهاز مع ذلك: انتظر بضع دقائق، ثم أعد تحميل الصفحة قبل أن تسجّل الدخول مرة أخرى.',
  couldNotAddDevice: 'لم تتمكن خدمة Kamui من إضافة هذا الجهاز.',
  pepperAlternative: 'إذا كان لديك ملف الاستعادة، فاختره في صفحة تسجيل الدخول وسجّل الدخول مرة أخرى.',
  pepperUnreadable: 'أجابت خدمة البحث عن الحسابات في Kamui بطريقة لم تتمكن هذه الصفحة من قراءتها.',
  pepperTimeout: 'لم تُجب خدمة البحث عن الحسابات في Kamui في الوقت المحدد. لم يتغير شيء. سجّل الدخول مرة أخرى.',
  pepperRateLimited:
    'وصل إلى خدمة البحث عن الحسابات في Kamui عدد كبير جدًا من تسجيلات الدخول في وقت قصير. انتظر دقيقة وسجّل الدخول مرة أخرى.',
  pepperDown: 'لا تُجيب خدمة البحث عن الحسابات في Kamui.',
  pepperRefused: 'رفضت خدمة البحث عن الحسابات في Kamui تسجيل الدخول هذا. سجّل الدخول مرة أخرى.',
  proverOwnersChanged: 'تغيّر حسابك أثناء إضافة هذا الجهاز. ابدأ تسجيل دخول جديدًا.',
  proverMismatch: 'لا يطابق تسجيل الدخول هذا الحساب الذي توقعه Kamui. أعد تحميل الصفحة وسجّل الدخول مرة أخرى.',
  proverNoProfile: 'لا يستطيع هذا الموقع التحقق من تسجيلات الدخول لهذه الشبكة.',
  proverProvider: 'لا يستطيع Kamui التحقق من تسجيلات الدخول من مزوّد الحساب هذا الآن. حاول مرة أخرى لاحقًا.',
  proverFailed:
    'لم يتمكن Kamui من التحقق من تسجيل دخولك في هذا المتصفح. ابدأ تسجيل دخول جديدًا؛ وإذا تكرر ذلك، فاستخدم كمبيوتر بذاكرة متاحة كافية.',
  loginCancelledAt: (who: string) => `ألغيت تسجيل الدخول لدى ${who}. لم يتغير شيء.`,
  loginIssuerFailed: (who: string) =>
    `تعذّر على ${who} إكمال تسجيل الدخول. حاول مرة أخرى؛ وإذا تكرر ذلك، فجرّب حسابًا آخر.`,
  loginStateMismatch:
    'لا تطابق إجابة تسجيل الدخول هذه تسجيل الدخول الذي بدأ على هذا الجهاز. ابدأ من جديد من هذه الصفحة.',
  loginUnreadable: 'أجابت خدمة تسجيل الدخول بشيء لم يتمكن Kamui من قراءته. حاول مرة أخرى.',
  loginNotListedYet:
    'أرسل Kamui طلب إضافة هذا الجهاز، لكن حسابك لا يدرجه بعد. انتظر دقيقة ثم أعد تحميل الصفحة؛ وإذا بقي هذا الجهاز غير مسجَّل الدخول، فسجّل الدخول مرة أخرى.',
  recoveryFileNotYours:
    'ملف الاستعادة هذا لا يخص الحساب الذي سجّلت الدخول به. لم يتغير شيء. ابدأ من جديد بالملف الصحيح، أو من دون ملف.',
  loginIncomplete: 'تعذّر إكمال تسجيل الدخول. ابدأ من جديد من هذه الصفحة.',
  siteAdvice: 'عد إلى الموقع وحاول مرة أخرى؛ وإذا تكرر ذلك، ففي الموقع خلل.',
  requestNotHttps:
    'طلب الموقع من Kamui أن يجيب على عنوان لا يستخدم https، وهذا ما لا يفعله Kamui أبدًا. أخبر الموقع بذلك؛ لم تتم الموافقة على أي شيء.',
  requestNoSender:
    'لا يستطيع Kamui معرفة الموقع الذي أرسل هذا الطلب. ابدأ من جديد من الموقع نفسه، لا من إشارة مرجعية أو رابط ملصوق. إذا تكرر ذلك، فقد تكون إضافة خصوصية أو أحد إعدادات المتصفح تخفي الموقع: اسمح بذلك لهذا الموقع أو استخدم متصفحًا آخر. وإذا لم يفد ذلك، فأخبر الموقع: قد يكون السبب سياسة referrer لديه.',
  requestWrongSender: 'لم يُرسل هذا الطلب من الموقع الذي يذكره، لذا رفضه Kamui. عد إلى الموقع وحاول مرة أخرى.',
  requestTooManyCalls: (calls: string) =>
    `طلب الموقع عددًا من الاستدعاءات في معاملة واحدة يزيد على ${calls}، وهذا ما لا يوافق عليه Kamui. أخبر الموقع بذلك.`,
  requestBadMessage: 'طلب الموقع نوعًا من التوقيع لا يُنشئه Kamui. أخبر الموقع بذلك؛ لم يُوقَّع أي شيء.',
  requestMessageTooLarge: 'الرسالة التي طلب الموقع توقيعها أكبر من أن يعرضها Kamui عليك، لذا لن يوقّعها Kamui.',
  requestVersion:
    'يستخدم هذا الموقع إصدارًا من Kamui لا تفهمه هذه الصفحة. على الموقع أن يُحدِّث؛ لم تتم الموافقة على أي شيء.',
  popupBlocked: 'حظر المتصفح نافذة Kamui. اسمح بالنوافذ المنبثقة لهذا الموقع وحاول مرة أخرى.',
  youCancelled: 'ألغيت العملية. لم يتغير شيء.',
  requestUnreadable: 'تعذّرت قراءة الطلب الذي أرسله هذا الموقع، لذا لم تتم الموافقة على أي شيء.',
  signerNoUserVerification:
    'لم يؤكد مفتاح المرور أنك أنت (لا رمز PIN ولا بصمة ولا تحقق بالوجه). حاول مرة أخرى وأكمل التحقق.',
  signerOtherSite:
    'أجاب مفتاح المرور هذا لموقع آخر، لذا لا يستطيع Kamui استخدام توقيعه هنا. افتح Kamui في علامة تبويب مستقلة وحاول مرة أخرى.',
  signerOtherPasskey: 'أجاب جهازك بمفتاح مرور غير الذي يوقّع به هنا. اختر مفتاح المرور الخاص بهذا الحساب.',
  signerNoPasskey: 'لم يُرجع هذا المتصفح مفتاح مرور. حاول مرة أخرى، أو استخدم متصفحًا آخر.',
  signerAlgorithm:
    'أنشأ هذا الجهاز نوعًا من مفاتيح المرور لا يستطيع Kamui استخدامه. جرّب جهازًا آخر أو مفتاح أمان، أو مدير كلمات مرور يزامن مفاتيح المرور.',
  signerOtherAccount: 'الحساب المحدد في محفظتك غير الحساب الذي بدأ هذه العملية. حدده مرة أخرى وأعد المحاولة.',
  signerUnsupported:
    'وقّعت محفظتك بطريقة لا يستطيع Kamui استخدامها. الحساب الذي له وصي، أو جهة توقيع مادية، أو عدة جهات توقيع غير مدعوم.',
  signerNoSignature: 'لم تُرجع محفظتك أي توقيع. حاول مرة أخرى.',
  signerMismatch: 'لم يطابق توقيع المحفظة حسابها. تحقق من الحساب المحدد في المحفظة وحاول مرة أخرى.',
  signerFailed: 'لم يجتز التوقيع التحقق. حاول مرة أخرى.',
  storageUnavailable:
    'لا يسمح هذا المتصفح لـ Kamui بالاحتفاظ بأي شيء لهذا الموقع، لذا لا يستطيع تسجيل دخولك هنا. اسمح ببيانات الموقع لهذا الموقع، أو افتح Kamui خارج النافذة الخاصة، ثم أعد تحميل الصفحة.',
  storageBroken:
    'مساحة تخزين Kamui في هذا المتصفح لا تعمل الآن: قد يحدث ذلك في نافذة خاصة، أو في متصفح مساحته قليلة. افتح Kamui في نافذة عادية، أو أفرغ بعض المساحة، ثم أعد تحميل الصفحة.',
  configUnreachable: 'لم يتمكن Kamui من الوصول إلى موقعه لتحميل إعداداته. تحقق من اتصالك، ثم أعد تحميل الصفحة.',
  configFailed:
    'لم يتمكن Kamui من تحميل إعدادات هذا الموقع، لذا لا يمكن عرض أي شيء. أعد تحميل الصفحة؛ وإذا تكرر ذلك، فالموقع متوقف.',
  relaySilent:
    'لم تُجب خدمة Kamui. ربما لا يزال طلب الاستعادة في طريقه؛ تحتفظ هذه الصفحة بالمفتاح الجديد وتتحقق من الحساب.',
  relayNotSent: 'لم تُرسل الاستعادة.',
  relayRefused: 'لم تُرسل الاستعادة: رفضتها خدمة Kamui.',
  registryUnreachable:
    'لم يتمكن Kamui من الوصول إلى قائمة جلساتك. الجلسة نفسها لم تتأثر. أعد تحميل الصفحة لتحاول مرة أخرى.',
  couldNotFinishDetails: 'لم يتمكن Kamui من إنهاء هذا. حاول مرة أخرى؛ وإذا تكرر ذلك، فالتفاصيل أدناه تذكر السبب.',
  nodeBusy: 'عقدة Starknet مشغولة الآن (طلبات كثيرة جدًا). انتظر قليلًا وحاول مرة أخرى.',
  contractNotFound: 'هذا الحساب غير موجود على هذه الشبكة.',
  starknetRefusedCall: 'رفضت Starknet هذا الاستدعاء. إذا غيّرت حسابك من جهاز آخر، فأعد تحميل الصفحة وحاول مرة أخرى.',
  starknetUnreachable: 'تعذّر الوصول إلى Starknet الآن. حاول مرة أخرى بعد قليل.',
  browserProblem: (name: string) => `أبلغ المتصفح عن مشكلة (${name}). أعد تحميل الصفحة وحاول مرة أخرى.`,
  walletCancelled: 'ألغيت العملية في محفظتك. لم يتغير شيء.',
  acceptedButRefused:
    'قبلت Starknet المعاملة، لكن حسابك رفض التغيير، فلم يتغير شيء. إذا غيّر جهاز آخر حسابك في هذه الأثناء، فأعد تحميل الصفحة وحاول مرة أخرى.',
  verifierFilesFailed:
    'لم يتمكن المتصفح من تحميل الملفات التي يحتاجها Kamui للتحقق من تسجيل دخولك. أعد تحميل الصفحة وحاول مرة أخرى.',
  serviceUnreachable: 'لم يتمكن Kamui من الوصول إلى خدمته. تحقق من اتصالك وحاول مرة أخرى.',
  couldNotFinish: 'لم يتمكن Kamui من إنهاء هذا.',
  problemExpired: 'انتهت بالفعل صلاحية الجلسة التي طلبها الموقع. على الموقع أن يطلبها مرة أخرى بوقت انتهاء لاحق.',
  problemNoCalls: 'طلب الموقع جلسة لا تتضمن أي معاملة.',
  problemNegativeFee: 'طلب الموقع حدًا أقصى للرسوم أقل من الصفر.',
  problemEmptyKey: 'أرسل الموقع مفتاح جلسة فارغًا.',
  problemEmptyScope: 'لم يذكر الموقع العقود التي يمكن للجلسة استدعاؤها.',
  problemTooManyEntries: (count: string) => `طلب الموقع عددًا من الأذونات في جلسة واحدة يزيد على ${count}.`,
  problemForbiddenEntrypoint: (entrypoint: string) =>
    `طلب الموقع استدعاء ${entrypoint}، وهذا ما لا يجوز لأي جلسة أن تفعله.`,
  problemSelfCall: 'طلب الموقع جلسة تتصرف في حسابك نفسه، وهذا ما لا يجوز لأي جلسة أن تفعله.',
  problemNoLimit: (entrypoint: string, token: string) =>
    `لم يضع الموقع حد إنفاق لـ ${entrypoint} على الرمز المميز ${token}. لا يوافق Kamui على استدعاء رمز مميز إلا بحد.`,
  problemUncovered: (entrypoint: string, token: string, notFungible: boolean) =>
    `طلب الموقع استدعاء '${entrypoint}' على ${token}${notFungible ? '، وهو ليس رمزًا مميزًا يمكن لـ Kamui وضع حد له' : ''}، دون أن يسألك في كل مرة. لا يحميك أي حد إنفاق هناك. يمكن للموقع أن يطلب منك الموافقة عليه معاملة واحدة في كل مرة بدلًا من ذلك.`,
  problemOutlives: (entrypoint: string, token: string) =>
    `طلب الموقع استدعاء '${entrypoint}' على ${token} دون أن يسألك في كل مرة. يسمح ذلك لآخرين بإنفاق رموزك المميزة، وما لا ينفقونه فورًا يبقى مسموحًا به بعد انتهاء الجلسة. يمكن للموقع بدلًا من ذلك أن يطلب موافقتك على كل معاملة على حدة.`,
  problemCouldNotCheckToken: (token: string) =>
    `لم يتمكن Kamui من التحقق من أن ${token} رمز مميز يعمل عليه حد الإنفاق. أعد تحميل هذه الصفحة للمحاولة مرة أخرى.`,
  problemUnknownPreset: (preset: string) =>
    `طلب الموقع وصفًا راجعه Kamui ("${preset}") لا يملكه هذا الموقع. لم تتم الموافقة على أي شيء؛ أخبر الموقع بذلك.`,
  problemPresetOrigin: (preset: string, origin: string) =>
    `الوصف المُراجَع "${preset}" الذي طلبه الموقع لم يُعَدّ لـ ${origin}. لم تتم الموافقة على أي شيء؛ أخبر الموقع بذلك.`,
  problemRenewOtherSite: (origin: string) =>
    `تمت الموافقة على هذه الجلسة أول مرة لـ ${origin}، لذا لا يجوز تجديدها إلا لذلك الموقع.`,

  // login.ts
  noBrowserProving:
    'لا يمكن إنشاء حسابات على هذا الموقع بعد. إذا كان لديك حساب، فسجّل الدخول بمفتاح المرور، أو استعده بمساعدة وصي. لإنشاء حساب، استخدم موقع Kamui يتيح تسجيل الدخول عبر Google أو Apple.',
  browserCannotProve: (services: string) =>
    `لا يستطيع هذا المتصفح إنشاء حساب Kamui أو إضافة نفسه إلى حساب عبر ${services}: يعمل ذلك في إصدار حديث من Chrome أو Edge أو Firefox أو Safari على كمبيوتر، وعلى بعض الهواتف والأجهزة اللوحية ذات الذاكرة الكافية. إذا كان لديك حساب، فاستخدم مفتاح مرور أضفته إليه. مفتاح المرور المحفوظ في سلسلة مفاتيح iCloud أو في مدير كلمات المرور من Google موجود على هاتفك أيضًا. لإنشاء حساب، افتح هذه الصفحة على كمبيوتر.`,
  fileTooLarge: 'هذا ليس ملف استعادة من Kamui: حجمه كبير جدًا.',
  fileNotRecoveryFile: (reason: string) => `هذا ليس ملف استعادة من Kamui (${reason}).`,
  fileOtherNetwork: 'ملف الاستعادة هذا لشبكة أخرى ولا يمكن استخدامه هنا.',
  fileOtherVersion: 'ملف الاستعادة هذا لإصدار آخر من حساب Kamui ولا يمكن استخدامه هنا.',
  fileOlderVersion: (services: string) =>
    `ملف الاستعادة هذا لإصدار أقدم من حساب Kamui، وتسجيل الدخول إليه عبر ${services} غير متاح على هذه الشبكة. سجّل الدخول بمفتاح مرور أُضيف إلى ذلك الحساب، أو استعده بمساعدة وصي.`,
  moveFromSignedOut: 'الحساب المراد النقل منه لم يعد مسجَّل الدخول على هذا الجهاز. أعد تحميل الصفحة.',
  doesNotReplace: 'هذا الحساب لا يحل محل حساب آخر. أعد تحميل الصفحة.',
  fileOtherIssuer: (service: string, issuer: string) =>
    `ملف الاستعادة هذا لتسجيل دخول عبر ${service}، لا عبر ${issuer}.`,
  anotherService: 'خدمة أخرى',
  fileOtherApplication: 'أُنشئ ملف الاستعادة هذا لتطبيق آخر ولا يمكن استخدامه هنا.',
  passkeyNoAccount: 'مفتاح المرور هذا غير مرتبط بحساب Kamui.',
  passkeyOtherSite: 'أُنشئ مفتاح المرور هذا لموقع آخر.',
  passkeyAccountNotDeployed: 'الحساب الذي يذكره مفتاح المرور هذا غير منشور على هذه الشبكة.',
  passkeyAccountOtherVersion: 'الحساب الذي يذكره مفتاح المرور هذا يعمل بإصدار آخر من Kamui ولا يمكن استخدامه هنا.',
  passkeyNotOwnerSignIn: (services: string) =>
    `مفتاح المرور هذا ليس مالكًا للحساب الذي يذكره. ربما أُزيل؛ سجّل الدخول عبر ${services} لتضيف مفتاحًا لهذا الجهاز بدلًا منه.`,
  passkeyNotOwnerNoSignIn:
    'مفتاح المرور هذا ليس مالكًا للحساب الذي يذكره. ربما أُزيل؛ استخدم مفتاح مرور آخر أُضيف إلى حسابك، أو استعد حسابك بمساعدة أوصيائك.',
  alreadySignedInOtherTab: 'سُجّل دخول هذا الجهاز بالفعل من علامة تبويب أخرى. لم يتغير شيء.',
  signedInWithPasskey: 'تم تسجيل الدخول بمفتاح المرور. لم تنتهِ أي جلسة.',
  earlierSignInFinished:
    'اكتمل تسجيل دخول سابق على هذا الجهاز في النهاية: هذا الجهاز مسجَّل الدخول. انتهت كل جلسة على حسابك عند إضافته.',
  signInInterrupted: (services: string) =>
    `توقف تسجيل دخول على هذا الجهاز قبل أن يكتمل. لم يُضف أي شيء إلى حسابك؛ تابع عبر ${services} لإكماله.`,
  closedWhileProving:
    'أُغلقت هذه الصفحة أثناء التحقق من تسجيل دخولك، والأرجح أن ذاكرة الجهاز نفدت. أغلق علامات التبويب والتطبيقات الأخرى وسجّل الدخول مرة أخرى، أو سجّل الدخول على كمبيوتر.',
  closedWhileProvingNotAdded:
    'أُغلقت هذه الصفحة أثناء التحقق من تسجيل دخولك، والأرجح أن ذاكرة الجهاز نفدت. لم يُضف هذا الجهاز إلى حسابك. أغلق علامات التبويب والتطبيقات الأخرى وسجّل الدخول مرة أخرى، أو سجّل الدخول على كمبيوتر.',
  earlierMoveFinished:
    'اكتمل تسجيل دخول سابق على هذا الجهاز في النهاية: حسابك الجديد موجود، وهذا الجهاز أحد مالكيه. الخطوة التالية: انقل أموالك إليه.',
  earlierPreviousFinished:
    'اكتمل تسجيل دخول سابق على هذا الجهاز في النهاية: هذا الجهاز مسجَّل الدخول إلى حسابك السابق أيضًا، ويمكن نقل أمواله من هنا.',
  signIn: 'تسجيل الدخول',
  pendingConnect: (origin: string) => `يريد ${origin} الاتصال. سجّل الدخول أولًا.`,
  pendingExecute: (origin: string) => `يطلب ${origin} منك الموافقة على معاملة. سجّل الدخول أولًا.`,
  pendingSign: (origin: string) => `يطلب ${origin} منك توقيع رسالة. سجّل الدخول أولًا.`,
  recoveryFileOptional: 'ملف الاستعادة (اختياري)',
  recoveryFileFor: (account: string) =>
    `ملف الاستعادة للحساب ${account}. سيؤخذ حسابك من هذا الملف، ولن تُسأل خدمة البحث عن الحسابات في Kamui.`,
  continueToCreate: (services: string) =>
    `تابع عبر ${services} لإنشاء حسابك، أو لإضافة هذا الجهاز إلى الحساب الذي لديك.`,
  continueWithGoogle: 'المتابعة عبر Google',
  continueWithApple: 'المتابعة عبر Apple',
  continueWithDiscord: 'المتابعة عبر Discord',
  continueWithFacebook: 'المتابعة عبر Facebook',
  continueWithTwitch: 'المتابعة عبر Twitch',
  firstSignInNote:
    'يستغرق أول تسجيل دخول على جهاز بضع دقائق، وينهي كل جلسة لدى مواقعك على كل جهاز. يتطلب متصفحًا حديثًا، ويُنصح بذاكرة 8 GB.',
  firstSignInNotePhone:
    'يستغرق أول تسجيل دخول على جهاز بضع دقائق، وينهي كل جلسة لدى مواقعك على كل جهاز. ينفّذ هذا الجهاز عملًا يستخدم جزءًا كبيرًا من ذاكرته لمدة دقيقة إلى ثلاث دقائق تقريبًا: أغلق علامات التبويب والتطبيقات الأخرى أولًا. إذا نفدت ذاكرته، تُغلق الصفحة وتسجّل الدخول مرة أخرى.',
  storageCanDisappear:
    'قد يختفي تخزين المتصفح. إذا فقد هذا المتصفح مفتاح هذا الجهاز (Safari بعد فترة من عدم الاستخدام، أو نافذة خاصة، أو مسح بيانات المواقع)، فستسجّل الدخول مرة أخرى؛ ملف الاستعادة لا يعيد المفتاح.',
  alreadyHaveAccount: 'لديك حساب بالفعل؟',
  passkeyFastPath:
    'مفتاح المرور الذي أضفته إلى حسابك على جهاز آخر يسجّل دخولك هنا فورًا. لا تحقق يستغرق دقائق، ولا تنتهي أي جلسة.',
  usePasskey: 'استخدام مفتاح مرور',
  measureHeading: 'قياس إثبات تسجيل الدخول (اختبار Sepolia)',
  measureNote:
    'للاختبار على هذه الشبكة فقط. سجّل الدخول بحساب موجود بالفعل على Sepolia: يُنشئ هذا المتصفح إثبات تسجيل الدخول، ويعرض المدة التي استغرقها، ثم يتوقف. لا يُرسل أي شيء إلى Starknet ولا يُضاف هذا الجهاز إلى الحساب.',
  measureWithGoogle: 'القياس عبر Google',
  measureWithDiscord: 'القياس عبر Discord',
  moreWaysToSignIn: 'طرق أخرى لتسجيل الدخول',
  recoverWithGuardian: 'الاستعادة بمساعدة وصي',
  lostKeyAndPasskeys: 'فقدت مفتاح هذا الجهاز ومفاتيح المرور؟',
  guardiansCanHelp:
    'إذا كان لحسابك أوصياء (محفظة Starknet أو Ethereum حددتها)، فيمكنهم منح هذا الجهاز مفتاحًا جديدًا. تستغرق الاستعادة سبعة أيام، ويستطيع أي مالك لا يزال لديه وصول أن يوقفها.',
  guardianRecoveryInProgress: (account: string) => `تجري من هذا الجهاز استعادة للحساب ${account} بمساعدة وصي.`,
  continueGuardianRecovery: 'متابعة الاستعادة بمساعدة وصي',
  haveRecoveryFile: 'لديك ملف استعادة؟',
  chooseRecoveryFile: (services: string) =>
    `اختره هنا، ثم تابع عبر ${services} كالمعتاد. يخبر الملف Kamui بحسابك عندما يتعذر الوصول إلى خدمة البحث عن الحسابات؛ إنه ليس مفتاحًا ولا يسجّل دخولك وحده.`,
  stepFinding: 'البحث عن حسابك',
  stepFindingNormal: 'عادةً ثوانٍ',
  stepCreating: 'إنشاء حسابك على Starknet',
  stepCreatingNormal: 'عادةً دقيقة أو دقيقتان، ولا يزيد على 20 دقيقة أبدًا',
  stepVerifying: 'التحقق من تسجيل دخولك في هذا المتصفح',
  stepVerifyingNormal: 'عادةً بضع دقائق على كمبيوتر مكتبي، ولا يزيد على 20 دقيقة أبدًا',
  stepVerifyingNormalPhone: 'عادةً من دقيقة إلى ثلاث دقائق على الهاتف أو الجهاز اللوحي، ولا يزيد على 20 دقيقة أبدًا',
  stepAdding: 'إضافة هذا الجهاز إلى حسابك',
  stepAddingNormal: 'عادةً دقيقة أو دقيقتان، ولا يزيد على 20 دقيقة أبدًا',
  statusLookingUp: 'جارٍ البحث عن حسابك…',
  statusChecking: 'جارٍ التحقق من حسابك على Starknet…',
  statusDeploying: 'جارٍ نشر حسابك…',
  statusSubmitting: 'جارٍ إرسال الإثبات…',
  signingIn: 'جارٍ تسجيل الدخول',
  signInStepsLabel: 'خطوات تسجيل الدخول',
  stepRunning: (step: string, elapsed: string, normal: string) => `${step}: ${elapsed} حتى الآن؛ ${normal}.`,
  stepSkipped: (step: string) => `${step}: غير مطلوبة، حسابك موجود بالفعل.`,
  stepDone: (step: string) => `${step}: تمت.`,
  signingInStep: (step: string, of: string) => `جارٍ تسجيل الدخول (الخطوة ${step} من ${of})`,
  signingInTitle: (step: string, of: string) => `Kamui: جارٍ تسجيل الدخول، الخطوة ${step} من ${of}`,
  keepPageOpen: 'أبقِ هذه الصفحة مفتوحة. يستغرق تسجيل الدخول على جهاز جديد بضع دقائق في المرة الأولى.',
  keepPageOpenPhone:
    'أبقِ هذه الصفحة مفتوحة والشاشة مضاءة، ولا تنتقل إلى تطبيق آخر. يستغرق التحقق من تسجيل دخولك من دقيقة إلى ثلاث دقائق على الهاتف أو الجهاز اللوحي.',
  runningElsewhere: 'يجري تسجيل دخول في علامة تبويب أخرى من هذا المتصفح. دعه يكتمل هناك، ثم أعد تحميل هذه الصفحة.',
  tryAgain: 'المحاولة مرة أخرى',
  newAccountQuestion: (service: string | undefined, previous: string, next: string) =>
    `في آخر مرة سجّلت فيها الدخول هنا ب${service ? `حساب ${service} هذا` : 'هذا الحساب'}، فتح حسابك في Kamui ${previous}. هذه المرة يؤدي تسجيل الدخول إلى ${next}، حيث لا يوجد حساب بعد. المتابعة تُنشئ حسابًا جديدًا فارغًا؛ لا يُنقل أي شيء من ${previous}.`,
  createNewAccount: 'إنشاء حساب جديد',
  nothingCreated: 'لم يُنشأ أي شيء.',
  uncheckedNoAccount:
    'لم يتمكن Kamui من التحقق على Starknet من حساب Kamui الذي يفتحه تسجيل الدخول هذا. لم يُنشأ أي شيء.',
  uncheckedStopped: 'لم يُنشأ أي شيء. سجّل الدخول مرة أخرى بعد قليل.',
  uncheckedBack: (account: string) =>
    `للعودة إلى ${account}، سجّل الدخول بمفتاح مرور لذلك الحساب، أو ابدأ من جديد واختر ملف الاستعادة الخاص به.`,
  uncheckedAccount: (account: string) =>
    `لم يتمكن Kamui من التحقق على Starknet هل يفتح تسجيل الدخول هذا حسابك ${account}، الذي فتحه هنا في المرة الماضية، أم يُنشئ حسابًا جديدًا. لم يُنشأ أي شيء.`,
  yesSignInHere: 'نعم، سجّل الدخول هنا',
  signInOtherVersion: 'تسجيل الدخول هذا لإصدار آخر من حساب Kamui ولا يمكن استخدامه هنا.',
  accountOlderVersion: (services: string) =>
    `يعمل حسابك بإصدار أقدم من Kamui، وتسجيل الدخول إليه عبر ${services} غير متاح على هذه الشبكة بعد. لم يتغير شيء. سجّل الدخول بمفتاح مرور أُضيف إلى حسابك، أو استعده بمساعدة وصي.`,
  previousWrongAccount: (account: string) =>
    `فتح تسجيل الدخول هذا ${account}، لا الحساب الذي يحل هذا محله. أُضيف مفتاح هذا الجهاز إليه؛ ولم يتغير شيء آخر. أعد تحميل الصفحة.`,
  signedInPrevious: 'تم تسجيل الدخول إلى حسابك السابق أيضًا؛ هذا الجهاز أحد مالكيه. يمكن الآن نقل أمواله من هذه الصفحة.',
  signInNotStartedHere: 'لم يبدأ تسجيل الدخول هذا من هنا. ابدأ من جديد.',
  noSignInAnswer: 'لم يُعثر على إجابة لتسجيل الدخول.',
  recoveryFileGone: 'ملف الاستعادة الذي اخترته لم يعد هنا. ابدأ من جديد.',
  measureNeedsAccount:
    'يتطلب القياس حسابًا موجودًا بالفعل على Sepolia. سجّل الدخول على كمبيوتر أولًا لإنشائه. لم يتغير شيء.',
  measureAlreadyOwner: 'هذا الجهاز مالك للحساب بالفعل، لذا لم يُنشأ إثبات. لم يتغير شيء.',
  proofMeasured: 'تم قياس الإثبات',
  proofMeasuredIn: (seconds: string) =>
    `أنشأ هذا المتصفح إثبات تسجيل الدخول في ${seconds} ث. لم يُرسل أي شيء إلى Starknet، ولم يُضف هذا الجهاز إلى حسابك.`,
  backToSignIn: 'العودة إلى تسجيل الدخول',
  cancelSignIn: 'إلغاء تسجيل الدخول',
  doneMoveExisted:
    'تم تسجيل الدخول إلى حسابك الجديد؛ أُضيف هذا الجهاز إلى مالكيه، وانتهت كل جلسة عليه. الخطوة التالية: انقل أموالك إليه.',
  doneMoveNew: 'حسابك الجديد جاهز، وهذا الجهاز مالكه. الخطوة التالية: انقل أموالك إليه.',
  doneExisted: 'تم تسجيل الدخول. أُضيف هذا الجهاز إلى حسابك؛ وانتهت كل جلسة عليه.',
  doneNew: 'حسابك جاهز، وهذا الجهاز مسجَّل الدخول.',

  // home.ts
  returnWithoutKeyNoProving: (services: string) =>
    `تتطلب العودة مفتاح مرور أُضيف إلى الحساب، أو الاستعادة بمساعدة وصي (تسجيل الدخول عبر ${services} غير متاح على هذه الشبكة بعد)`,
  returnWithoutKey: 'تسجيل الدخول مرة أخرى يعني التحقق من تسجيل دخولك من جديد، وهذا يستغرق بضع دقائق',
  accountChangesUnpaid:
    'لا يدفع Kamui حاليًا رسوم التغييرات على حسابك على هذه الشبكة، لذا تُرفض إضافة مفتاح مرور أو محفظة أو وصي، وإزالة مالك، وإلغاء جلسة. حسابك وجلساته تواصل العمل.',
  registryFull:
    'قائمة جلساتك لدى Kamui ممتلئة. الجلسة التي تمت الموافقة عليها على هذا الجهاز تظهر هنا لكنها لا تظهر على أجهزتك الأخرى. ألغِ الجلسات التي لم تعد تستخدمها.',
  sessionsHeading: (count: string) => `الجلسات (${count})`,
  sessionsNote:
    'تتيح الجلسة لموقع أن يتصرف نيابة عن حسابك ضمن حدود، دون أن يسألك في كل مرة. الحدود المعروضة هنا مقروءة من حسابك. أسماء المواقع هي ما سجّله Kamui عند موافقتك على كل جلسة.',
  registryUnavailable:
    'لم يتمكن Kamui من تحميل قائمة جلساتك، لذا قد تنقص بعضها هنا. تواصل العمل حتى تنتهي صلاحيتها أو تُلغى. "إلغاء كل الجلسات" ينهيها كلها، المدرجة وغير المدرجة.',
  noSessions: 'لا يملك أي موقع جلسة على حسابك.',
  calledItself: (name: string) => `قدّم نفسه باسم "${name}".`,
  reviewedByKamui: (name: string) => `راجعه Kamui: ${name}.`,
  scopeUnknownEntries: (permissions: string, known: string) =>
    `يحتفظ حسابك لهذه الجلسة بـ ${permissions}، ويعرف Kamui ${known} منها. ربما تستطيع استدعاء أكثر مما هو معروض. ألغها إذا لم تتعرف عليها.`,
  unlimitedToken: 'تستطيع هذه الجلسة إنفاق أي مبلغ من هذا الرمز المميز: ',
  revoke: 'إلغاء',
  revokeQuestion: (origin: string) => `أتريد إلغاء الجلسة الخاصة بـ ${origin}؟ سيتعين على الموقع أن يطلب منك من جديد.`,
  yesRevoke: 'نعم، ألغها',
  revokingSession: 'جارٍ إلغاء الجلسة…',
  revokeAll: 'إلغاء كل الجلسات',
  revokeAllQuestion: 'أتريد إلغاء كل جلسة على حسابك؟ سيتعين على كل موقع أن يطلب منك من جديد.',
  yesRevokeAll: 'نعم، ألغها كلها',
  revokingAll: 'جارٍ إلغاء كل الجلسات…',
  walletsHeading: 'المحافظ',
  noWalletExtension:
    'لم يُعثر على أي إضافة محفظة في هذا المتصفح. يمكن إضافة محفظة Starknet (Ready أو Braavos) أو محفظة Ethereum (MetaMask أو Rabby) مثبتة هنا كمالك لحسابك.',
  walletIsOwner:
    'المحفظة التي تضيفها تصبح مالكًا: تستطيع الموافقة على الجلسات، والتوقيع عن حسابك، وإزالة المالكين الآخرين. إضافة محفظة تنهي كل جلسة على حسابك.',
  ownersFullWallet: (count: string) => `عدد مالكي حسابك ${count}، وهو أقصى ما يتسع له. أزل أحدهم قبل إضافة محفظة.`,
  addStarknetWallet: (wallet: string) => `إضافة ${wallet} (محفظة Starknet)`,
  addWalletQuestion: (wallet: string) =>
    `أتريد إضافة ${wallet} مالكًا لحسابك؟ ستطلب منك التوقيع مرة واحدة. ستنتهي كل جلسة على حسابك.`,
  yesAddIt: 'نعم، أضفها',
  walletAccepts: (wallet: string) => `${wallet} تقبل الملكية…`,
  addingWallet: 'جارٍ إضافة المحفظة إلى حسابك…',
  walletAdded: (wallet: string) => `أُضيفت ${wallet} مالكًا لحسابك.`,
  ethereumLookupFailed: 'تعذّر التحقق من دعم محافظ Ethereum. أعد تحميل هذه الصفحة لتحاول مرة أخرى.',
  ethereumUnavailable:
    'لا يملك هذا الحساب أداة تحقق EIP-191. لإضافة محفظة Ethereum مالكًا أو وصيًا في Kamui، انتقل إلى حساب Kamui جديد يدعم EIP-191.',
  addEthereumWallet: 'إضافة محفظة Ethereum',
  addEthereumQuestion:
    'أتريد إضافة محفظة Ethereum الخاصة بك مالكًا لحسابك؟ ستطلب منك توقيع رسالة مرة واحدة. ستنتهي كل جلسة على حسابك.',
  ethereumAccepts: 'محفظة Ethereum تقبل الملكية…',
  ethereumAdded: 'أُضيفت محفظة Ethereum مالكًا لحسابك.',
  guardiansHeading: 'الأوصياء',
  proposingGuardian: 'جارٍ اقتراح الوصي…',
  guardianProposed: 'تم اقتراح الوصي. عد بعد 48 ساعة لإكمال إضافته.',
  guardiansExplained: (days: string) =>
    `يستطيع الأوصياء معًا استعادة هذا الحساب إذا فقدت كل مالكيه: عندما يوافق عدد كافٍ منهم، يُضاف مالك جديد بعد فترة انتظار مدتها ${days} من الأيام، ما لم تلغِ ذلك. لا يوقّع الوصي عن حسابك أبدًا. تستغرق إضافة وصي 48 ساعة.`,
  cancelRecovery: 'إلغاء هذه الاستعادة',
  yesCancelIt: 'نعم، ألغها',
  cancellingRecovery: 'جارٍ إلغاء الاستعادة…',
  recoveryCancelled: 'أُلغيت الاستعادة.',
  noGuardians: 'ليس لحسابك أوصياء.',
  columnKey: 'المفتاح',
  columnWeight: 'الوزن',
  remove: 'إزالة',
  removeGuardianQuestion: (kind: string) => `أتريد إزالة هذا الوصي (${kind})؟`,
  removalAlreadyProposed: (kind: string) => `إزالة هذا الوصي (${kind}) مقترحة بالفعل.`,
  removalLowersCounted: (lower: string, left: string) =>
    `من دون هذا الوصي لا يستطيع الأوصياء الآخرون بلوغ عدد الموافقات المطلوب، لذا يُقترح أيضًا اشتراط موافقة ${lower} من المتبقين (${left})، ويستغرق ذلك 48 ساعة. عد عندها وأكمل التغييرين معًا: إذا اكتمل الأول وحده، فقد يتمكن هذا الوصي من بدء استعادة بموافقات أقل.`,
  removalLowersWeighted: (lower: string) =>
    `من دون هذا الوصي لا يستطيع الأوصياء الآخرون بلوغ عدد الموافقات المطلوب، لذا يُقترح أيضًا اشتراط وزن إجمالي قدره ${lower}، ويستغرق ذلك 48 ساعة. عد عندها وأكمل التغييرين معًا: إذا اكتمل الأول وحده، فقد يتمكن هذا الوصي من بدء استعادة بموافقات أقل.`,
  removalTakes24: 'تستغرق الإزالة 24 ساعة.',
  removalLastGuardian: 'إنه آخر وصي لديك، لذا تستغرق الإزالة 48 ساعة. بعدها لا يستطيع أي وصي استعادة حسابك.',
  yesRemoveIt: 'نعم، أزله',
  proposingRemoval: 'جارٍ اقتراح الإزالة…',
  removalProposed: 'تم اقتراح الإزالة. عد بعد 24 ساعة لإكمالها.',
  removalProposed48: 'تم اقتراح الإزالة. عد بعد 48 ساعة لإكمالها.',
  thresholdCounted: (threshold: string, guardians: string) =>
    `يجب أن يوافق ${threshold} من ${guardians} على أي استعادة.`,
  thresholdWeighted: (threshold: string, total: string) =>
    `لا يُحسب أوصياؤك كلهم بالقدر نفسه: تحتاج الاستعادة إلى موافقات يبلغ مجموع أوزانها ${threshold}، من أصل ${total} لهم جميعًا. لا تغيّر هذه الصفحة الحد الأدنى إلا عندما يكون وزن كل وصي 1.`,
  requireThreshold: (threshold: string, of: string) => `اشتراط ${threshold} من ${of}`,
  requireThresholdQuestion: (threshold: string, of: string) =>
    `أتريد اشتراط موافقة ${threshold} من ${of} من الأوصياء على أي استعادة؟ يستغرق التغيير 48 ساعة ويلغي أي استعادة جارية.`,
  yesChangeIt: 'نعم، غيّره',
  proposingThreshold: 'جارٍ اقتراح الحد الأدنى…',
  changeProposed: 'تم اقتراح التغيير. عد بعد 48 ساعة لإكماله.',
  pendingAdd: (label: string) => `إضافة ${label} وصيًا`,
  pendingRemove: (label: string) => `إزالة ${label}`,
  pendingThreshold: (label: string) => `اشتراط ${label}`,
  finishChange: (what: string) => `إكمال: ${what}`,
  finishAdd: (label: string) => `إضافة ${label} وصيًا`,
  finishRemove: (label: string) => `إزالة ${label}`,
  finishThreshold: (label: string) => `اشتراط ${label}`,
  completingChange: 'جارٍ إكمال التغيير…',
  changeCompleted: 'اكتمل التغيير.',
  pendingProposed: (what: string, when: string) => `${what}: مقترح، ويمكن إكماله ${when}.`,
  finishRemoveAndLower: (label: string, threshold: string) => `إكمال: إزالة ${label} واشتراط ${threshold} للاستعادة`,
  completingBoth: 'جارٍ إكمال التغييرين…',
  bothCompleted: 'اكتمل التغييران.',
  removalWaitsCounted: (label: string, count: number, n: string) =>
    `إزالة ${label}: مقترحة. يمكن إكمالها عندما لا تتطلب الاستعادة أكثر من ${counted(count, n, ['وصي', 'وصيين', 'أوصياء', 'وصيًا'])}: غيّر ذلك أولًا.`,
  removalWaitsWeighted: (label: string, weight: string) =>
    `إزالة ${label}: مقترحة. يمكن إكمالها عندما لا تتطلب الاستعادة وزنًا إجماليًا يزيد على ${weight}: غيّر ذلك أولًا.`,
  walletLabel: (wallet: string) => `${wallet} (محفظة Starknet)`,
  addGuardianButton: (label: string) => `إضافة ${label} وصيًا`,
  addGuardianQuestion: (label: string) =>
    `أتريد إضافة ${label} وصيًا؟ سيوقّع رسالة واحدة الآن ليثبت أنه يستطيع الموافقة على استعادة، وسيتمكن من استعادة حسابك مع الأوصياء الآخرين بعد 48 ساعة. لا يوقّع عن حسابك.`,
  walletSharesAccount: (wallet: string) => `${wallet} تشارك حسابها…`,
  addEthereumGuardian: 'إضافة محفظة Ethereum وصيًا',
  addEthereumGuardianQuestion:
    'أتريد إضافة محفظة Ethereum الخاصة بك وصيًا؟ ستوقّع رسالة واحدة الآن ليُعرف مفتاحها، ثم تستطيع استعادة حسابك مع الأوصياء الآخرين بعد 48 ساعة.',
  ethereumRevealsKey: 'محفظة Ethereum تكشف مفتاحها…',
  noEthereumWallet: 'لم يُعثر على أي محفظة Ethereum.',
  thisPasskey: 'مفتاح المرور هذا',
  thisDevice: 'هذا الجهاز',
  protectHeading: 'احمِ هذا الحساب',
  doneMark: 'تم: ',
  checkPasskeyDone:
    'أحد مالكي هذا الحساب مفتاح مرور. يسجّل دخولك على جهاز آخر، ولا يمنعك فقدان مفتاح المتصفح من الدخول.',
  checkPasskeyTodo:
    'أضف مفتاح مرور، حتى لا يمنعك مسح المتصفح أو فقدانه من الدخول. مفتاح المرور الذي يزامنه مدير كلمات المرور، مثل سلسلة مفاتيح iCloud أو مدير كلمات المرور من Google، يسجّل دخولك على هاتفك أيضًا.',
  addPasskey: 'إضافة مفتاح مرور',
  checkGuardiansDone: (guardians: string) => `يستطيع ${guardians} استعادة هذا الحساب إذا فقدت كل مالكيه.`,
  checkGuardiansTodo: 'حدد وصيًا: محفظة، أو شخصًا تثق به، يستطيع إعادتك إلى حسابك إذا فقدت كل مالكيه.',
  addGuardian: 'إضافة وصي',
  checkFileDone: (time: string) => `ملف الاستعادة محفوظ حسب تأشيرك في ${time}.`,
  checkFileTodo: 'نزّل ملف الاستعادة واحتفظ به خارج المتصفح.',
  downloadRecoveryFile: 'تنزيل ملف الاستعادة',
  allDone: 'اكتمل كل شيء.',
  someDone: (done: string, of: string) => `تم ${done} من ${of}.`,
  recoveryFileHeading: 'ملف الاستعادة',
  noRecoveryFile: (services: string) =>
    `سجّلت الدخول بمفتاح مرور، لذا لا يحمل هذا الجهاز ملف استعادة. يُنشأ الملف عند تسجيل الدخول عبر ${services}؛ نزّله من جهاز سجّل الدخول بهذه الطريقة.`,
  keepFileOutside:
    'احتفظ بهذا الملف خارج المتصفح. يمكن مسح تخزين المتصفح، ومن ذلك ما يفعله Safari بعد فترة من عدم الاستخدام. فقدان مفتاح هذا الجهاز يتطلب تسجيل دخول آخر ينهي كل جلسة؛ وقد يبقى المفتاح المفقود في قائمة الأجهزة حتى تزيله.',
  keepACopy:
    'احتفظ بنسخة. مع تسجيل دخولك، تتيح لك الوصول إلى حسابك حتى لو فُقدت يومًا خدمة البحث عن الحسابات في Kamui نفسها: اختر الملف في صفحة تسجيل الدخول. من يملك الملف يستطيع معرفة حسابك، لكنه لا يستطيع استخدامه.',
  savedACopy: 'حفظت نسخة خارج المتصفح',
  fileMarkedSaved: 'تم التأشير على ملف الاستعادة بأنه محفوظ.',
  fileChangedElsewhere:
    'تغيّر الحساب في علامة تبويب أخرى. أعد تحميل هذه الصفحة قبل التأشير على ملف الاستعادة بأنه محفوظ.',
  previousAccountWarning: (account: string) =>
    `هذا الجهاز مسجَّل الدخول أيضًا إلى الحساب الذي يحل هذا محله، ${account}؛ تسجيل الخروج ينسى ذلك المفتاح هنا أيضًا، ويمكنك تسجيل الدخول إليه مرة أخرى من هذه الصفحة.`,
  readingAccount: 'جارٍ قراءة حسابك…',
  waitingForStarknet: 'في انتظار Starknet…',
  thisDevicesKey: 'مفتاح هذا الجهاز',
  thisKind: (kind: string) => `هذا المالك (${kind})`,
  removeOwnerQuestion: (what: string) => `أتريد إزالة ${what} من حسابك؟ ستنتهي كل جلسة على حسابك.`,
  removingOwner: 'جارٍ إزالة المالك…',
  recoveredNote: (time: string, count: number, n: string) =>
    `دخل هذا الجهاز إلى حسابك عبر استعادة بمساعدة الأوصياء (${time}). ${count === 1 ? 'المالك السابق لا يزال مدرجًا ويستطيع' : `المالكون السابقون (${n}) لا يزالون مدرجين ويستطيعون`} التوقيع عن حسابك: أزل من لم تعد تملكه منهم.`,
  dismissStillHold: 'تجاهل، لا أزال أملكها',
  yourAccount: 'حسابك',
  rowAddress: 'العنوان',
  ownersHeading: (count: string, max: string) => `المالكون (${count} من ${max})`,
  ownersNote:
    'لكل جهاز تسجّل الدخول عليه مفتاحه الخاص. مفتاح المرور أو المحفظة التي تضيفها مالك أيضًا. إزالة أي مالك تنهي كل جلسة على حسابك.',
  protectWithPasskey: 'احمِ هذا الحساب بمفتاح مرور',
  deviceKeyInBrowser: (returning: string) =>
    `يوقّع هذا الجهاز بمفتاح محفوظ في هذا المتصفح. مسح بيانات الموقع يُفقده، و${returning}. أما مفتاح المرور فيوجد على هذا الجهاز، أو على مفتاح أمان، أو على هاتفك، أو في مدير كلمات المرور، وغالبًا ما يتزامن مع أجهزتك الأخرى، ويسجّل دخولك عليها دون انتظار. استبدال المفتاح ينهي كل جلسة على حسابك.`,
  replaceWithPasskey: 'استبدال مفتاح هذا الجهاز بمفتاح مرور',
  replaceQuestion:
    'أتريد استبدال مفتاح هذا الجهاز بمفتاح مرور؟ لن يبقى المفتاح الموجود في هذا المتصفح مالكًا، وستنتهي كل جلسة على حسابك.',
  yesUsePasskey: 'نعم، استخدم مفتاح مرور',
  addPasskeyKeepKey: 'إضافة مفتاح مرور مع الاحتفاظ بمفتاح هذا الجهاز',
  addPasskeyQuestion: 'أتريد إضافة مفتاح مرور إلى حسابك؟ ستنتهي كل جلسة على حسابك.',
  yesAddPasskey: 'نعم، أضف مفتاح مرور',
  passkeyLivesOn:
    'يوجد مفتاح المرور على هذا الجهاز، أو على مفتاح أمان، أو على هاتفك، أو في مدير كلمات المرور، ويسجّل دخولك على جهاز آخر فورًا. إضافة مفتاح مرور تنهي كل جلسة على حسابك.',
  keyOnlyOthers: (services: string) =>
    `تسجيل الدخول عبر ${services} غير متاح على هذه الشبكة بعد: لتسجيل الدخول هنا مرة أخرى، استخدم مفتاح مرور أُضيف إلى هذا الحساب، أو اطلب الاستعادة من أوصيائك. أي جهاز آخر لا يزال مسجَّل الدخول يواصل العمل.`,
  keyOnlyAlone: (services: string) =>
    `هذا المفتاح هو المالك الوحيد لحسابك، وتسجيل الدخول عبر ${services} غير متاح على هذه الشبكة بعد: من دونه، لا يعيدك إلى حسابك إلا الاستعادة بمساعدة الأوصياء. أضف مفتاح مرور أولًا.`,
  fileDeletedToo: 'يُحذف أيضًا ملف الاستعادة المخزن على هذا الجهاز؛ نزّله أولًا إذا لم تكن لديك نسخة.',
  signOut: 'تسجيل الخروج',
  signOutPasskeyNote: 'تسجيل الخروج ينسى حسابك على هذا الجهاز. يبقى مفتاح المرور حيث أُنشئ ويبقى مالكًا لحسابك.',
  signOutKeyNote:
    'تسجيل الخروج ينسى مفتاح هذا الجهاز هنا. يبقى المفتاح مالكًا لحسابك على Starknet حتى تزيله من جهاز لا يزال مسجَّل الدخول.',
  signOutPasskeyQuestion:
    'أتريد تسجيل الخروج على هذا الجهاز؟ ينسى Kamui حسابك هنا؛ يبقى مفتاح المرور حيث أُنشئ ويبقى مالكًا لحسابك، ويمكن إزالته من قائمة المالكين على جهاز لا يزال مسجَّل الدخول.',
  signOutKeyQuestion:
    'أتريد تسجيل الخروج على هذا الجهاز؟ ينسى Kamui مفتاح هذا الجهاز هنا؛ يبقى المفتاح مالكًا لحسابك حتى تزيله من جهاز آخر.',
  yesSignOut: 'نعم، سجّل الخروج',

  // home-controller.ts
  sessionRevoked: (origin: string) => `أُلغيت الجلسة الخاصة بـ ${origin}.`,
  revocationNotShown: 'أُرسل الإلغاء لكن الحساب لا يزال يعرض الجلسة.',
  walletNotShown: 'أُرسلت المحفظة لكن الحساب لا يعرضها. إذا غيّر جهاز آخر حسابك في هذه الأثناء، فحاول مرة أخرى.',
  allSessionsRevoked: 'أُلغيت كل جلسة على حسابك.',
  ownerRemoved: 'أُزيل المالك. انتهت كل جلسة على حسابك.',
  walletIsGuardian: 'هذه المحفظة وصي على حسابك. لا يمكن للوصي أن يكون مالكًا أيضًا: اختر محفظة أخرى.',
  candidateAlreadyGuardian: (label: string) => `${label} وصي بالفعل.`,
  candidateIsOwner: (label: string) => `${label} مالك لحسابك. لا يمكن للمالك أن يكون وصيًا أيضًا: اختر محفظة أخرى.`,

  // approval-controller.ts
  sessionNotShown: 'أُرسلت الجلسة لكن الحساب لا يعرضها.',
  signatureNotAccepted: 'لا يقبل حسابك توقيع هذا الجهاز. سجّل الدخول مرة أخرى وأعد المحاولة.',

  // owner.ts
  passkeyRemovedSignIn: 'لم يعد مفتاح المرور هذا مالكًا لحسابك. سجّل الدخول مرة أخرى.',

  // vault.ts
  storageHint:
    'لم يتعهد هذا المتصفح بالاحتفاظ ببيانات Kamui لهذا الموقع. النافذة الخاصة تتخلص منها عند إغلاقها، ومسح بيانات الموقع يزيلها؛ وكلاهما يسجّل خروج هذا الجهاز حتى تسجّل الدخول مرة أخرى.',

  // proving.ts
  statusVerifying: 'جارٍ التحقق من تسجيل دخولك في هذا المتصفح. أبقِ هذه الصفحة مفتوحة…',
  statusPreparingSignIn: 'جارٍ تحضير تسجيل دخولك في هذا المتصفح…',
  statusPreparingProof: 'جارٍ تحضير إثبات المتصفح…',
  statusLoadingVerifier: 'جارٍ تحميل أداة التحقق (نحو 100 MB عند أول استخدام)…',

  // token-calls.ts
  uncoveredUnreadable: (entrypoint: string) =>
    `لم يتمكن Kamui من التحقق مما إذا كان حد الإنفاق يحميك عندما يستدعي هذا الموقع '${entrypoint}'. أعد تحميل هذه الصفحة للتحقق مرة أخرى.`,
  uncoveredCanMove: (entrypoint: string) =>
    `يمكن لهذا الموقع نقل رموزك المميزة أو NFT أو تسليمها باستخدام '${entrypoint}' دون أن يسألك مرة أخرى، ولا ينطبق عليه أي حد إنفاق.`,
  uncoveredOutlives: (entrypoint: string) =>
    `يمكن لهذا الموقع أن يسمح لآخرين بإنفاق رموزك المميزة باستخدام '${entrypoint}' دون أن يسألك مرة أخرى. وما لا ينفقونه فورًا يبقى مسموحًا به بعد انتهاء الجلسة.`,

  // wallets.ts
  walletAlreadyOwner: 'هذه المحفظة مالك لحسابك بالفعل.',
  walletGaveNoAccount: (wallet: string) => `لم تقدّم ${wallet} أي حساب.`,
  walletOtherNetwork: (wallet: string) => `${wallet} على شبكة أخرى. حوّلها إلى شبكة هذا الحساب وحاول مرة أخرى.`,
  walletNoSingleKeyOwner: (wallet: string) =>
    `حساب ${wallet} لا يكشف مفتاح توقيع واحدًا، لذا لا يمكن أن يكون مالكًا. المحفظة التي لها وصي أو عدة جهات توقيع غير مدعومة.`,
  ethereumGaveNoAccount: 'لم تقدّم محفظة Ethereum أي حساب.',

  // passkey-registration.ts
  passkeyAlreadyOwner: 'مفتاح المرور هذا مالك لحسابك بالفعل.',
  passkeyNotDiscoverable:
    'أنشأت أداة المصادقة لديك مفتاح مرور لا يستطيع تسجيل دخولك على جهاز آخر. لم يُضف أي شيء. جرّب أداة مصادقة أخرى، أو مدير كلمات مرور يزامن مفاتيح المرور.',
  passkeyAccepts: 'مفتاح المرور يقبل الملكية…',
  addingPasskeyRetiring: 'جارٍ إضافة مفتاح المرور وإيقاف مفتاح هذا الجهاز…',
  addingPasskey: 'جارٍ إضافة مفتاح المرور إلى حسابك…',
  passkeyReplacedKey: 'تم: يوقّع هذا الجهاز الآن بمفتاح المرور، وأُزيل مفتاحه القديم من حسابك.',
  passkeyAdded: 'أُضيف مفتاح المرور إلى حسابك.',
  passkeyNotShown: 'أُرسل مفتاح المرور لكن الحساب لا يعرضه. إذا غيّر جهاز آخر حسابك في هذه الأثناء، فحاول مرة أخرى.',

  // eviction.ts
  evictKeyOfAnotherDevice: 'مفتاح جهاز آخر',
  evictPasskey: 'مفتاح المرور',
  evictStarknetWallet: 'محفظة Starknet',
  evictEthereumWallet: 'محفظة Ethereum',
  evictTheOwner: 'المالك',
  evictedOwner: (what: string, key: string) => `${what} ${key}`,
  evictionQuestion: (count: string, owner: string) =>
    `عدد مالكي حسابك ${count}، وهو أقصى ما يتسع له. تسجيل الدخول هنا يزيل أقدمهم، ${owner}، وينهي كل جلسة على حسابك. أتريد المتابعة؟`,
  evictionRefused:
    'لم يتغير شيء: لم يُضف هذا الجهاز ولم يُزل أي مالك. لإفساح المجال، افتح Kamui على جهاز مسجَّل الدخول، وأزل مالكًا لم تعد تستخدمه، ثم سجّل الدخول هنا مرة أخرى.',
  ownersUnreadable:
    'لم يتمكن Kamui من قراءة مالكي حسابك على Starknet، لذا لا يستطيع معرفة هل يزيل تسجيل الدخول هنا أحدهم. لم يتغير شيء.',
  ownersUnchecked: 'لم يتغير شيء: لم يُضف هذا الجهاز. سجّل الدخول مرة أخرى عندما يمكن الوصول إلى Starknet.',

  // approval.ts
  callsItself: (name: string) => `يقدّم نفسه باسم "${name}". ثق بالعنوان أعلاه، لا بالاسم.`,
  checkTheSite: 'تأكد من أن هذا هو الموقع الذي جئت منه.',
  rowYourAccount: 'حسابك',
  rowNetwork: 'الشبكة',
  belowIsWhatWasAsked: 'في الأسفل ما طلبه الموقع. لم تتم الموافقة على أي جزء منه.',
  earlierHandedBack: (at: string, until: string) =>
    `وُقّعت معاملتك السابقة لهذا الموقع (${at}) وأُعيدت إلى الموقع، الذي قد يرسلها حتى ${until}. إذا كان هذا الطلب يطلب الشيء نفسه، فانتظر حتى ذلك الوقت ثم أعد تحميل هذه الصفحة: الموافقة الآن قد تنفّذه مرتين.`,
  earlierMayLandSession: (at: string, until: string) =>
    `أُرسلت موافقتك السابقة على جلسة لهذا الموقع (${at})، لكن النافذة أُغلقت قبل أن تؤكدها Starknet، وقد تتم حتى ${until}. إذا كان هذا الطلب يطلب الشيء نفسه، فانتظر حتى ذلك الوقت ثم أعد تحميل هذه الصفحة: الموافقة الآن قد تنفّذه مرتين.`,
  earlierMayLandTransaction: (at: string, until: string) =>
    `أُرسلت معاملتك السابقة لهذا الموقع (${at})، لكن النافذة أُغلقت قبل أن تؤكدها Starknet، وقد تتم حتى ${until}. إذا كان هذا الطلب يطلب الشيء نفسه، فانتظر حتى ذلك الوقت ثم أعد تحميل هذه الصفحة: الموافقة الآن قد تنفّذه مرتين.`,
  earlierLostTransaction: (at: string) =>
    `تمت معاملتك السابقة لهذا الموقع (${at})، لكن ربما لم يتلقَّ الموقع إجابة Kamui: أُغلقت النافذة قبل أن تُعاد إليه. ما فعلته المعاملة ظاهر من الموقع.`,
  earlierSessionActive: (until: string) =>
    `هذه الجلسة على حسابك حتى ${until}؛ وهي مدرجة في صفحة حسابك، حيث يمكنك إلغاؤها.`,
  earlierCreatesSecond: 'الموافقة على هذا الطلب تُنشئ جلسة ثانية.',
  earlierLostApproval: (at: string) =>
    `تمت موافقتك السابقة لهذا الموقع (${at})، لكن ربما لم يتلقَّ الموقع إجابة Kamui: أُغلقت النافذة قبل أن تُعاد إليه.`,
  existingSessions: (sessions: string, until: string) =>
    `لدى هذا الموقع بالفعل ${sessions} على حسابك، أحدثها سارية ${until}. الموافقة تُنشئ جلسة أخرى؛ وتواصل الجلسات العمل حتى تنتهي صلاحيتها أو تلغيها من صفحة حسابك.`,
  untilMoment: (time: string, relative: string) => `حتى ${time} (${relative})`,
  existingSessionCovers: (until: string) =>
    `لدى هذا الموقع بالفعل جلسة على حسابك سارية ${until}، وهي تسمح بالفعل بكل ما يُطلب هنا. الموافقة تُنشئ جلسة ثانية؛ وتواصل الأولى العمل حتى تنتهي صلاحيتها أو تلغيها من صفحة حسابك.`,
  existingSessionNotCovers: (until: string) =>
    `لدى هذا الموقع بالفعل جلسة على حسابك سارية ${until}، لا تسمح بكل ما يُطلب هنا. الموافقة تُنشئ جلسة ثانية؛ وتواصل الأولى العمل حتى تنتهي صلاحيتها أو تلغيها من صفحة حسابك.`,
  readingRequest: 'جارٍ قراءة الطلب…',
  approvingSession: 'جارٍ الموافقة على الجلسة…',
  sessionRenewal: 'تجديد الجلسة',
  connectionRequest: 'طلب اتصال',
  renewalAsks:
    'يطلب تجديد جلسة موجودة بالفعل على حسابك: إذن بالتصرف نيابة عن حسابك دون أن يسألك في كل مرة. الموافقة تستبدل تلك الجلسة بالحدود أدناه؛ ويبدأ عدّ معاملاتها وفترات إنفاقها من جديد.',
  sessionAsks: 'يطلب جلسة: إذن بالتصرف نيابة عن حسابك دون أن يسألك في كل مرة، ضمن هذه الحدود.',
  renewalUnchecked:
    'لم يتمكن Kamui من التحقق من الموقع الذي وافقت له على هذه الجلسة أول مرة. لا توافق إلا إذا جئت من الموقع أعلاه.',
  whatItMayCall: 'ما يمكنه استدعاؤه',
  reviewedPreset: (name: string) =>
    `راجعه Kamui: تحقق القائمون عليه مما يمكن لـ "${name}" استدعاؤه. الأسماء أدناه مأخوذة من تلك المراجعة؛ افتح أحدها لرؤية عنوانه.`,
  presetOtherNetwork: (preset: string) =>
    `مراجعة Kamui لـ "${preset}" لا تشمل شبكة Starknet هذه. ما يلي هو طلب الموقع نفسه.`,
  presetOverride: 'طلب هذا الموقع أكثر مما راجعه Kamui له. ما يلي لم يُتحقق منه.',
  limitsHeading: 'الحدود',
  spendingLimitsHeading: 'حدود الإنفاق',
  sessionCanSign:
    'ما دامت الجلسة قائمة، يستطيع هذا الموقع أيضًا توقيع رسائل باسم حسابك. تنتهي عندما تنتهي صلاحيتها، أو عندما تضيف جهازًا أو تزيله، أو عندما تلغيها.',
  willNotApprove: 'لن يوافق Kamui على هذا الطلب:',
  approve: 'موافقة',
  deny: 'رفض',
  sendingTransaction: 'جارٍ إرسال المعاملة…',
  signingTransaction: 'جارٍ توقيع المعاملة…',
  transactionRequest: 'طلب معاملة',
  fullAuthority:
    'يطلب منك الموافقة على معاملة واحدة من حسابك. يستخدم هذا صلاحيتك الكاملة: لا ينطبق عليه أي حد للجلسة ولا أي حد إنفاق.',
  callOf: (call: string, of: string) => `الاستدعاء ${call} من ${of}`,
  rowArguments: 'المعاملات الممرَّرة',
  none: 'لا شيء',
  sendsAmount: (amount: string, unidentified: boolean) =>
    `يرسل ${amount}${unidentified ? ' من رمز مميز غير معروف' : ''} من حسابك.`,
  approvesAmount: (amount: string, unidentified: boolean) =>
    `يسمح لعنوان آخر بإنفاق ما يصل إلى ${amount}${unidentified ? ' من رمز مميز غير معروف' : ''} من حسابك.`,
  rowTo: 'إلى',
  rowSpender: 'الجهة المنفِقة',
  rowAmount: 'المبلغ',
  amountSmallestUnit: (amount: string, raw: string) => `${amount} (${raw} بأصغر وحدة)`,
  willNotApproveTransaction:
    'لن يوافق Kamui على هذا الطلب. لا يمكن تغيير مفاتيح الأجهزة والجلسات والحدود إلا هنا في Kamui، وليس من أي موقع أبدًا.',
  handBackNote: (origin: string) =>
    `إذا وافقت، يوقّع Kamui هذه المعاملة ويعيدها إلى ${origin}، الذي يرسلها ويدفع رسوم الشبكة. يمكن أن تتم مرة واحدة، كما هي معروضة تمامًا، خلال 10 دقائق.`,
  transactionSent: 'أُرسلت المعاملة',
  transactionNoReference: (origin: string) =>
    `تمت معاملتك على Starknet، لكن خدمة Kamui لم تسلّم مرجعها قط، لذا لا يستطيع Kamui تمريره إلى ${origin}. عد إلى الموقع: ما فعلته المعاملة ظاهر هناك.`,
  signatureRequest: 'طلب توقيع',
  signMessageWarning:
    'يطلب منك توقيع رسالة واحدة باسم حسابك. لا يُرسل أي شيء إلى Starknet ولا تُدفع أي رسوم، لكن التوقيع قد يُلزمك بما تقوله الرسالة. لا توقّع إلا ما تفهمه، ولموقع تثق به.',
  whoMessageIsFor: 'لمن الرسالة',
  siteWrittenValues: 'هذه القيم كتبها الموقع. لا يستطيع Kamui التحقق منها.',
  messageHeading: (type: string) => `الرسالة (${type})`,
  columnField: 'الحقل',
  columnType: 'النوع',
  columnValue: 'القيمة',
  messageHash: 'تجزئة الرسالة',
  messageHashNote: 'ما يوقّعه حسابك، للحساب والشبكة المذكورين أعلاه.',
  rowHash: 'التجزئة',
  fullTypedData: 'البيانات المنظَّمة كاملة',
  willNotSign: 'لن يوقّع Kamui هذه الرسالة:',
  requestTargetsAccount: (entrypoint: string) => `الاستدعاء ${entrypoint} يستهدف حسابك نفسه`,
  requestOutsideExecution: 'إنها معاملة مكتوبة على شكل رسالة (تنفيذ خارجي)',
  requestNoNetwork: 'لا تذكر أي شبكة',
  requestOtherNetwork: 'إنها لشبكة غير شبكة حسابك',
  sign: 'توقيع',
  signing: 'جارٍ التوقيع…',

  // submissions.ts
  earlierUncheckable: 'تعذّر التحقق من الموافقة السابقة عند كتلة مقبولة. حاول مرة أخرى.',
  approvalChangedTryAgain: 'تغيّرت هذه الموافقة في نافذة أخرى. حاول مرة أخرى.',
  requestIntentMismatch: 'يطابق هذا الطلب معرّف موافقة سابقة لكنه يطلب إجراءات مختلفة. عد إلى الموقع لتقديم طلب جديد.',
  checkingEarlierAttempt: 'جارٍ التحقق هل تمت المحاولة السابقة…',
  requestAlreadyDenied: 'رُفض هذا الطلب من قبل. عد إلى الموقع لتقديم طلب جديد.',
  requestChangedElsewhere: 'تغيّر هذا الطلب في نافذة أخرى. عد إلى الموقع لتقديم طلب جديد.',
  approvalBeingSigned: 'يجري توقيع هذه الموافقة في نافذة أخرى. حاول مرة أخرى بعد أن تنتهي.',
  approvalChangedReturn: 'تغيّرت هذه الموافقة في نافذة أخرى. عد إلى الموقع لتقديم طلب جديد.',
  approveAgain: 'عندما تكون مستعدًا، اضغط "موافقة" مرة أخرى: يتحقق Kamui أولًا هل تمت، ولا يرسلها مرتين أبدًا.',
  savedApprovalMissing: 'الموافقة المحفوظة تنقصها معاملتها الموقَّعة.',
  serviceDidNotConfirmSession: 'لم تؤكد خدمة Kamui أن الجلسة أُرسلت، لذا ربما تمت وربما لم تتم.',
  serviceDidNotConfirmTransaction: 'لم تؤكد خدمة Kamui أن المعاملة أُرسلت، لذا ربما تمت وربما لم تتم.',
  waitingForNetwork: 'في انتظار الشبكة…',
  receiptNotYet: 'لا يُظهر الإيصال بعد معاملة مقبولة وناجحة.',
  starknetNotConfirmedSession: 'لم تؤكد Starknet الجلسة بعد، لذا ربما تمت وربما لم تتم.',
  starknetNotConfirmedTransaction: 'لم تؤكد Starknet المعاملة بعد، لذا ربما تمت وربما لم تتم.',

  // migration.ts
  moveHeading: 'الانتقال إلى حسابك الجديد في Kamui',
  movePartsStay: 'تبقى مفاتيح المرور والأوصياء والجلسات مع الحساب الذي أُضيفت إليه ولا تُنقل.',
  moveCreate:
    'أنشئ حسابك الجديد: تابع بتسجيل الدخول نفسه الذي استخدمته لهذا الحساب. يصبح المفتاح الذي يوقّع به هذا الجهاز أول مالك للحساب الجديد، ولا تنتهي أي جلسة على هذا الحساب.',
  moveCreateNoProving: (services: string) =>
    `يتطلب إنشاء الحساب الجديد تسجيل الدخول عبر ${services}، وهو غير متاح على هذه الشبكة بعد.`,
  moveSignInTakes: 'يستغرق تسجيل الدخول بضع دقائق في المرة الأولى، كما حدث مع هذا الحساب.',
  moveFunds:
    'انقل أموالك: STRK وETH والرموز المميزة الأخرى التي يدرجها Kamui، من هذا الحساب إلى الجديد، في معاملة واحدة يدفع Kamui رسومها.',
  moveProtect: 'احمِ الحساب الجديد: أضف إليه مفتاح مرور وأوصياء من جديد.',
  moveIntro:
    'تعمل حسابات Kamui الآن بإصدار أحدث. يواصل هذا الحساب العمل كما هو؛ والانتقال يمنحك حسابًا بالإصدار الجديد وينقل أموالك إليه، في ثلاث خطوات.',
  yesFinish: 'نعم، أنهِ',
  accountChangedElsewhere: 'تغيّر الحساب في علامة تبويب أخرى. أعد تحميل هذه الصفحة.',
  readingPreviousBalances: 'جارٍ قراءة أرصدة حسابك السابق…',
  previousNotHere: (account: string, funds: string) =>
    `يحل هذا الحساب محل ${account}، الذي لا يزال يحتفظ بـ ${funds}، لكن هذا الجهاز غير مسجَّل الدخول إلى ذلك الحساب، لذا لا يمكن نقل أمواله من هنا بعد.`,
  previousNeedsSignIn: (services: string) =>
    `يتطلب نقلها تسجيل الدخول إلى الحساب السابق عبر ${services}، وهو غير متاح على هذه الشبكة بعد. يستطيع أي جهاز لا يزال مسجَّل الدخول إليه أن ينقلها.`,
  signInToPrevious:
    'سجّل الدخول إلى الحساب السابق بتسجيل الدخول نفسه الذي استخدمته له. يُضاف المفتاح الذي يوقّع به هذا الجهاز إلى ذلك الحساب، ويبقى هذا الحساب مسجَّل الدخول، ثم يمكن نقل الأموال من هذه الصفحة.',
  columnInPrevious: 'في الحساب السابق',
  couldNotBeRead: 'تعذّرت قراءته',
  finishWithoutMoving: 'الإنهاء دون نقل',
  finishWithoutMovingQuestion: (funds: string, account: string) =>
    `أتريد إنهاء الانتقال دون نقل ${funds}؟ ستبقى في ${account}، ولن تعرض هذه الصفحة بعد ذلك إلا الحساب الجديد.`,
  fundsStillThere: (funds: string) => `انقل أموالك: لا يزال ${funds} في الحساب السابق.`,
  balancesUnreadable: 'انقل أموالك: تعذّرت قراءة بعض أرصدة الحساب السابق بعد.',
  fundsMoved: 'نُقلت أموالك إلى هذا الحساب.',
  nothingToMove: 'لا يوجد ما يُنقل: لا يحتفظ الحساب السابق بأي من الرموز المميزة التي ينقلها Kamui.',
  newAccountExists: 'حسابك الجديد موجود، وهذا الجهاز أحد مالكيه.',
  protectBelow: 'احمِ الحساب الجديد: القائمة تحت "احمِ هذا الحساب" أدناه.',
  replacesOlder: (account: string) => `يحل هذا الحساب محل ${account}، الذي يعمل بإصدار أقدم من Kamui.`,
  previousAccount: 'الحساب السابق',
  thisAccount: 'هذا الحساب',
  tokenLeftWhereItIs: 'الرمز المميز الذي تعذّرت قراءته يبقى في مكانه. أعد تحميل الصفحة لتحاول مرة أخرى.',
  moveOneTransaction:
    'ينتقل كل ما هو مدرج في معاملة واحدة من الحساب السابق إلى هذا الحساب. يدفع Kamui رسومها، ولا يقبل وجهةً إلا حسابك الجديد أنت.',
  moveEverything: 'نقل كل شيء إلى الحساب الجديد',
  moveQuestion: (funds: string, account: string) =>
    `أتريد نقل ${funds} من ${account} إلى هذا الحساب؟ يدفع Kamui رسوم المعاملة.`,
  yesMoveIt: 'نعم، انقلها',
  movingFunds: 'جارٍ نقل أموالك…',
  movedFunds: (funds: string) => `نُقل ${funds} إلى هذا الحساب.`,
  previousStays:
    'يبقى الحساب السابق على Starknet مع مالكيه وأوصيائه وجلساته، ويبقى المالك الذي سجّل هذا الجهاز الدخول به هناك مالكًا له. الإنهاء يجعل هذه الصفحة تعرض حسابك الجديد وحده فقط.',
  finishMoving: 'إنهاء الانتقال',
  finishMovingQuestion:
    'أتريد إنهاء الانتقال؟ لن تعرض هذه الصفحة بعد ذلك إلا الحساب الجديد؛ ويبقى الحساب السابق على Starknet كما هو.',
  listSeparator: '، ',

  // recovery-notice.ts, recovery-controller.ts: a pending recovery, shown and cancelled
  overrideRecoveryHeading: 'هناك من يحاول استعادة هذا الحساب',
  guardianRecoveryHeading: 'يعمل أوصياؤك على استعادة هذا الحساب',
  overrideRecoveryStarted: (started: string, service: string) =>
    `في ${started} استُخدم تسجيل دخول بحسابك على ${service} في تطبيق آخر لإضافة جهاز جديد إلى هذا الحساب.`,
  overrideRecoveryNotYou: 'إذا لم تكن أنت من بدأها، فألغها الآن. وإذا بدأت استعادة بنفسك، فتأكد من تطابق هذا الوقت.',
  guardianRecoveryStarted: (started: string) => `في ${started} وافقوا على مالك جديد.`,
  guardianRecoveryNotAsked: 'إذا لم تطلب ذلك، فألغِ هذه الاستعادة الآن.',
  recoveryControlAnyMoment: 'يمكن أن تنتقل السيطرة إلى الجهة الجديدة في أي لحظة.',
  recoveryControlIn: (left: string) => `الوقت المتبقي قبل انتقال السيطرة إلى الجهة الجديدة: ${left}.`,
  recoveryControlUntil: (until: string) => `يمكن أن تنتقل السيطرة إلى الجهة الجديدة في أي لحظة، حتى ${until}.`,
  recoveryControlUnless: (left: string, at: string) =>
    `إذا لم تلغِها، فستنتقل السيطرة إلى الجهة الجديدة. الوقت المتبقي: ${left} (${at}).`,
  recoveryStartedAgain: (service: string) =>
    `ألغيت استعادة من قبل. إذا لم تبدأ هذه أيضًا، فتوقف عن استخدام أي تطبيق سجّلت الدخول إليه مؤخرًا عبر ${service}، وتحقق من حسابك على ${service} بحثًا عن عمليات تسجيل دخول لا تعرفها.`,
  newDeviceNotAdded: 'لم يُضف الجهاز الجديد. تبقى تطبيقاتك متصلة.',
  guardiansMayStartAnother:
    'قد يستطيع أوصياؤك بدء استعادة أخرى فورًا. أزل أي وصي لم تعد تثق به: تستغرق الإزالة 24 ساعة.',
  recoveryMayStartAgain:
    'افتح هذه الصفحة مرة أخرى خلال سبعة أيام. قد تُبدأ استعادة من جديد، والاستعادة الجديدة تنتظر سبعة أيام أيضًا.',
  recoveryNotStartedByYou: (service: string) =>
    `إذا لم تبدأها أنت، فتوقف عن استخدام أي تطبيق سجّلت الدخول إليه مؤخرًا عبر ${service}، وتحقق من حسابك على ${service} بحثًا عن عمليات تسجيل دخول لا تعرفها.`,
  isPreviousAccount: (account: string) => `هذا حسابك السابق، ${account}.`,
  recoveryUnchecked: 'لم يتمكن Kamui من التحقق مما إذا كان هناك من يستعيد هذا الحساب.',
  previousRecoveryUnchecked: (account: string) =>
    `لم يتمكن Kamui من التحقق مما إذا كان هناك من يستعيد حسابك السابق، ${account}.`,
  checkingAgain: 'جارٍ التحقق…',
  seeDetails: 'عرض التفاصيل',
  lookingItUp: 'جارٍ البحث…',
  rowNewKey: 'المفتاح الجديد',
  rowNewOwner: 'المالك الجديد',
  rowStarted: 'البدء',
  rowGetsControl: 'انتقال السيطرة',
  transactionNotFound: 'لم يعثر Kamui عليها. أغلق التفاصيل وافتحها للمحاولة مرة أخرى.',
  newKeyNotFound: 'لم يعثر Kamui عليه.',
  ownersChangedHeading: 'تغيّر مالكو هذا الحساب',
  ownersChangedSinceCancel: (day: string) => `منذ أن ألغيت استعادة في ${day}، أُضيف مالك أو أُزيل.`,
  ownersChangedSince: (day: string) => `منذ ${day}، أُضيف مالك أو أُزيل.`,
  recoveryFinishedFirst: 'اكتملت الاستعادة قبل أن يمكن إلغاؤها، وأُضيف مالك.',
  checkOwnersBelow: 'راجع القائمة أدناه وأزل كل مالك لا تعرفه.',
  cancelUncertain:
    'لم يتمكن Kamui من تأكيد الإلغاء، فربما تم وربما لم يتم. انتظر دقيقة، ثم اضغط "إلغاء هذه الاستعادة" مرة أخرى: يتحقق Kamui أولًا.',
  cancelUnread: 'تم الإلغاء، لكن Kamui لم يتمكن من قراءة حسابك مرة أخرى للتحقق منه. أعد تحميل هذه الصفحة بعد دقيقة.',

  // upgrades.ts: upgrading the account in place
  upgradeAvailable: 'يتوفر إصدار جديد من Kamui',
  upgradeSameAccount: 'يبقى عنوانك ورموزك المميزة وNFT كما هي. لا يوجد ما يُنقل.',
  upgradeTakes:
    'تستغرق الترقية 48 ساعة. حتى تكتمل يعمل حسابك كما كان، ويستطيع أي جهاز مسجّل الدخول إليه إلغاءها. تسجيل الدخول على جهاز جديد، أو إضافة مالك أو إزالته، يلغيها أيضًا.',
  upgradeExpired: 'لم تكتمل ترقيتك الأخيرة في الوقت المحدد وانتهت صلاحيتها. يمكنك بدؤها من جديد.',
  upgradeOwnersChanged: 'أُلغيت ترقيتك الأخيرة لأن مالكي حسابك تغيّروا. يمكنك بدؤها من جديد.',
  upgradeUnchecked:
    'لم يتمكن Kamui من التحقق مما إذا كانت هناك ترقية لحسابك قيد الانتظار. أعد تحميل الصفحة للمحاولة مرة أخرى.',
  startUpgrade: 'بدء الترقية',
  startUpgradeQuestion:
    'أتريد بدء الترقية إلى الإصدار الجديد؟ يمكنك إكمالها بعد 48 ساعة، ويستطيع أي من أجهزتك إلغاءها حتى ذلك الحين.',
  yesStartIt: 'نعم، ابدأها',
  startingUpgrade: 'جارٍ بدء الترقية…',
  upgradeStarted: 'بدأت الترقية. عد بعد 48 ساعة لإكمالها.',
  upgradeWithdrawn: 'سحب Kamui هذا الإصدار، لذا لا يمكن إكمال الترقية الآن.',
  upgradeFinishNow: (until: string) => `يمكن إكمالها الآن، حتى ${until}.`,
  upgradeFinishLater: (when: string) => `يمكن إكمالها ${when}.`,
  upgradeReadyHeading: 'ترقيتك جاهزة',
  upgradeWaitingHeading: 'ترقيتك قيد الانتظار',
  upgradeStartedHere: 'بدأت ترقية إلى الإصدار الجديد من Kamui من هذا الجهاز.',
  upgradeWaitingNote:
    'يعمل حسابك كما كان حتى تكتمل الترقية. يستطيع أي جهاز مسجّل الدخول إليه إلغاءها. تسجيل الدخول على جهاز جديد، أو إضافة مالك أو إزالته، يلغيها أيضًا.',
  upgradeStartedElsewhere: 'هناك ترقية لحسابك قيد الانتظار، وبحسب ما يستطيع Kamui معرفته لم يبدأها هذا الجهاز.',
  upgradeVersionUnknown: 'وهي إلى إصدار لا يعرفه هذا الموقع.',
  upgradeNotYou: 'إذا لم تبدأها على جهاز آخر، فألغها الآن، ثم أزل كل مالك لا تعرفه.',
  cancelUpgrade: 'إلغاء الترقية',
  cancelUpgradeQuestion: 'أتريد إلغاء الترقية؟ يبقى حسابك على الإصدار الذي يعمل به الآن.',
  cancellingUpgrade: 'جارٍ إلغاء الترقية…',
  upgradeCancelled: 'أُلغيت الترقية. يبقى حسابك على الإصدار الذي يعمل به الآن.',
  finishUpgrade: 'إكمال الترقية',
  finishingUpgrade: 'جارٍ إكمال الترقية…',
  upgradeFinished: 'اكتملت الترقية. يعمل حسابك بالإصدار الجديد من Kamui.',

  // guardians.ts
  guardianNumbered: (kind: string, n: string) => `${kind} (الوصي ${n})`,
  thresholdLabelCounted: (n: string, of: string) => `${n} من ${of} للاستعادة`,
  thresholdLabelWeighted: (n: string, total: string) => `وزن إجمالي قدره ${n} من ${total} للاستعادة`,
  walletOnOtherNetwork: (wallet: string) => `${wallet} على شبكة أخرى.`,
  walletNoSingleKeyGuardian: (wallet: string) => `حساب ${wallet} لا يكشف مفتاح توقيع واحدًا، لذا لا يمكن أن يكون وصيًا.`,
  walletCannotGuard: (wallet: string) =>
    `لم توقّع ${wallet} بمفتاح التوقيع الوحيد لحسابها، لذا لم تستطع الموافقة على استعادة ولا يمكن أن تكون وصيًا. المحفظة التي لها وصي (مثل Argent Shield)، أو جهة توقيع مادية، أو عدة جهات توقيع غير مدعومة.`,

  // recover-guardian.ts
  accountAddress: 'عنوان الحساب',
  recoverIntro:
    'إذا فقدت كل مالكي حسابك، يستطيع أوصياؤه أن يمنحوك مالكًا جديدًا. اكتب عنوان حسابك. إذا دعوت وصيًا برابط، فستجده في تلك الرسالة.',
  findGuardians: 'البحث عن الأوصياء',
  notAnAddress: 'هذا ليس عنوان Starknet.',
  readingTheAccount: 'جارٍ قراءة الحساب…',
  noAccountAtAddress: 'لا يوجد حساب منشور على هذا العنوان في هذه الشبكة.',
  accountOtherVersion: 'يعمل هذا الحساب بإصدار آخر من Kamui ولا يمكن استعادته هنا.',
  lookingForGuardians: 'جارٍ البحث عن الأوصياء في هذا المتصفح…',
  guardiansMustApprove: (guardians: string, threshold: string) => `${guardians}؛ يجب أن يوافق ${threshold}.`,
  guardianHere: (n: string, kind: string, label: string) => `الوصي ${n}: ${kind} (${label}، في هذا المتصفح)`,
  guardianNotHere: (n: string, kind: string) => `الوصي ${n}: ${kind} (ليس في هذا المتصفح)`,
  approveAndStart: 'الموافقة وبدء الاستعادة',
  back: 'رجوع',
  earlierRecoveryExpired:
    'لم تكتمل استعادة سابقة لهذا الحساب قط ولم يعد إكمالها ممكنًا. يجب مسحها قبل أن تبدأ استعادة جديدة.',
  clearIt: 'مسحها',
  recoveryInFlight: (when: string) =>
    `توجد استعادة جارية لهذا الحساب بالفعل؛ يمكن إكمالها ${when}. الجهاز الذي بدأها وحده يحمل المفتاح الجديد.`,
  onlyPasskeyHere: 'على هذا الموقع، لا يستطيع تسجيل الدخول إلا مفتاح مرور أُضيف إلى الحساب من قبل.',
  signInInstead: (services: string) => `سجّل الدخول عبر ${services} بدلًا من ذلك إذا كان الحساب قد أُنشئ بهذه الطريقة.`,
  noGuardiansToRecover: 'ليس لهذا الحساب أوصياء، لذا لا يمكن استعادته بهذه الطريقة.',
  recoveryTooSoon: (when: string) =>
    `بدأت استعادة لهذا الحساب قبل أقل من 12 ساعة، ويرفض الحساب أي استعادة أخرى حتى ذلك الحين. يستطيع أوصياؤك الموافقة على استعادة ${when}.`,
  makingKey: 'جارٍ إنشاء مفتاح لهذا الجهاز…',
  guardianApproves: (label: string) => `${label} يوافق…`,
  startingRecovery: 'جارٍ بدء الاستعادة…',
  clearingExpired: 'جارٍ مسح الاستعادة المنتهية…',
  recoveryUncheckable: 'تعذّر التحقق من الاستعادة عند كتلة مقبولة. حاول مرة أخرى.',
  recoveryInProgress: 'الاستعادة جارية',
  recoveryAccountAndKey: (account: string, key: string) => `الحساب ${account}، والمفتاح الجديد لهذا الجهاز ${key}.`,
  checkAgain: 'التحقق مرة أخرى',
  initiationUnknown:
    'ربما وصل الطلب الذي يبدأ هذه الاستعادة وربما لم يصل. يحتفظ هذا الجهاز بالمفتاح الجديد حتى تمكن قراءة Starknet من جديد.',
  approvedOnceReadable: (when: string) =>
    `وافق الأوصياء. يمكن إكمال الاستعادة ${when}، بعد أن تمكن قراءة Starknet من جديد؛ احتفظ بتخزين هذا المتصفح حتى ذلك الحين، فالمفتاح الجديد موجود هنا فقط.`,
  waitPassedUnreadable:
    'انقضت فترة الانتظار. تحقق مرة أخرى عندما تمكن قراءة Starknet؛ إكمال الاستعادة عندئذ يضيف مفتاح هذا الجهاز مالكًا.',
  recoveryComplete: 'اكتملت الاستعادة: مفتاح هذا الجهاز الآن مالك لحسابك، وانتهت كل جلسة عليه.',
  recoveryIsComplete:
    'الاستعادة مكتملة: مفتاح هذا الجهاز مالك للحساب. مفاتيح الأجهزة المفقودة لا تزال مالكة أيضًا: افتح الحساب وأزلها.',
  openAccount: 'فتح الحساب',
  recoveryNotInFlight:
    'هذه الاستعادة ليست جارية: لم تبدأ قط، أو ألغاها مالك، أو مُسحت. المفتاح الذي أُنشئ هنا لم يُضف قط.',
  startOver: 'البدء من جديد',
  legacyRecordUncertain:
    'سجل الاستعادة القديم هذا لا يتضمن تفاصيل الموافقة. لا يعرض الحساب الاستعادة، ولا يستطيع هذا الجهاز معرفة هل لا يزال بالإمكان بدؤها. احتفظ بالمفتاح وتحقق مرة أخرى لاحقًا.',
  recoveryNotShownYet: (latest: string | undefined) =>
    `لا يعرض الحساب هذه الاستعادة بعد، لكن الطلب الذي يبدأها ربما لا يزال في طريقه. يحتفظ هذا الجهاز بالمفتاح الجديد حتى تظهر الاستعادة أو يصبح بدؤها مستحيلًا${latest ? ` (${latest} على الأكثر)` : ''}.`,
  recoveryTimeRanOut:
    'انتهى الوقت المتاح لإكمال هذه الاستعادة: لم يعد بإمكانها إضافة المفتاح الذي أُنشئ هنا. امسحها، ثم يستطيع الأوصياء الموافقة على استعادة جديدة.',
  clearAndStartOver: 'المسح والبدء من جديد',
  waitPassed: 'انقضت فترة الانتظار. إكمال الاستعادة يضيف مفتاح هذا الجهاز مالكًا وينهي كل جلسة على الحساب.',
  completeRecovery: 'إكمال الاستعادة',
  completingRecovery: 'جارٍ إكمال الاستعادة…',
  recoverySentNotListed: 'أُرسلت الاستعادة لكن الحساب لا يدرج المفتاح الجديد بعد. تحقق مرة أخرى بعد قليل.',
  giveUpRecovery: 'التخلي عن هذه الاستعادة',
  giveUpQuestion:
    'أتريد التخلي عن هذه الاستعادة؟ يُحذف المفتاح الجديد الذي أُنشئ هنا. إذا كانت الاستعادة جارية أو لا تزال ستبدأ، فلن يستطيع أي شيء آخر إكمالها، وستمنع أي استعادة أخرى حتى يلغيها مالك أو تنتهي صلاحيتها.',
  yesGiveUp: 'نعم، تخلَّ عنها',
  recoveryCompletedKept:
    'الاستعادة مكتملة: المفتاح الذي أُنشئ هنا الآن مالك للحساب، لذا يُحتفظ به. افتح الحساب لتسجّل الدخول به.',

  // guardian-request.ts, guardian-page.ts: guardians on other devices
  addressFirst: 'اكتب العنوان أو ألصقه أولًا.',
  askGuardiansTitle: 'اطلب من أوصيائك',
  askGuardiansIntro: 'أرسل إليهم الرابط واتصل بهم. يوافق كل منهم على جهازه ويرسل إليك إجابة.',
  approvalsCount: (n: string, threshold: string) => `الموافقات: ${n} من ${threshold}`,
  approvalsWeight: (weight: string, threshold: string) => `مجموع أوزان الموافقات: ${weight} من ${threshold}`,
  guardianApproved: (n: string, kind: string) => `الوصي ${n}: ${kind}، وافق`,
  guardianWaiting: (n: string, kind: string) => `الوصي ${n}: ${kind}، لا إجابة بعد`,
  checkCodeLabel: 'طابقا هذا الرمز عبر الهاتف',
  checkCodeAsker: 'اقرأه لكل وصي في مكالمة. يجب أن يرى الرمز نفسه.',
  timeToApprove: (left: string, time: string) => `يجب أن تصل كل الموافقات خلال ${left} (قبل ${time}).`,
  startsAlone: 'تبدأ الاستعادة تلقائيًا مع آخر موافقة.',
  shareRequest: 'مشاركة الطلب',
  shareRequestAgain: 'مشاركته مرة أخرى',
  copyLink: 'نسخ الرابط',
  linkCopied: 'تم نسخ الرابط.',
  requestMessage: (time: string) =>
    `فقدت الوصول إلى حسابي في Kamui وأحتاج إلى موافقتك بصفتك وصيًا عليه. من فضلك اتصل بي قبل أن توافق. يعمل الرابط حتى ${time}:`,
  approveHere: 'الموافقة بمحفظة على هذا الجهاز',
  noGuardianHere:
    'لا توجد في هذا المتصفح محفظة لوصي لم يوافق بعد. إذا كانت لديك عدة حسابات في محفظتك، فاختر الحساب الصحيح وحاول مرة أخرى.',
  pasteAnswer: 'ألصق إجابة',
  addAnswer: 'إضافة الإجابة',
  answerAdded: 'أُضيفت الموافقة.',
  answerKnown: 'سبق أن وافق هذا الوصي.',
  startRecovery: 'بدء الاستعادة',
  sendAgain: 'إرسالها مرة أخرى',
  worksWhen: (when: string) => `يعمل هذا الزر ${when}.`,
  approvalsKept: (time: string) => `موافقاتك محفوظة على هذا الجهاز. حاول مرة أخرى قبل ${time}.`,
  waitPastDeadline: (when: string) =>
    `يستطيع Kamui المحاولة مرة أخرى ${when}، بعد انتهاء هذه الموافقات. اطلب من أوصيائك من جديد عندئذ.`,
  requestNotSaved:
    'لم يتمكن هذا المتصفح من حفظ المفتاح الجديد، لذا لم يُنشأ أي طلب. اخرج من التصفح الخاص أو حرّر بعض المساحة ثم حاول مرة أخرى.',
  requestEnded: 'انتهى الوقت قبل وصول موافقات كافية. لم يبدأ شيء. اطلب من جديد: على كل وصي أن يوافق على الطلب الجديد.',
  requestOutdated: 'تغيّر مالكو الحساب أو أوصياؤه، لذا لم تعد هذه الموافقات محتسبة. اطلب من جديد.',
  askAgain: 'الطلب من جديد',
  stopAsking: 'إيقاف الطلب',
  stopAskingQuestion: 'هل توقف الطلب؟ يُحذف المفتاح الجديد والموافقات من هذا الجهاز، ولا يعود الرابط الذي أرسلته مفيدًا.',
  yesStopAsking: 'نعم، أوقف الطلب',
  linkUnreadable: 'هذا ليس رابط Kamui كاملًا. انسخ الرسالة كاملة وألصقها مرة أخرى.',
  linkNewer: 'أُنشئ هذا الرابط بإصدار أحدث من هذه الصفحة. أعد التحميل وافتحه مرة أخرى.',
  linkOtherNetwork: (network: string) => `هذا الرابط مخصص لـ ${network}. افتحه على ذلك الموقع.`,
  notAnAnswer: 'هذه ليست إجابة على طلبك. الإجابة هي الرسالة التي يحصل عليها الوصي بعد الموافقة.',
  answerToAnother: 'هذه الإجابة لطلب آخر. أرسل إلى ذلك الوصي الرابط الحالي.',
  answerRefused: 'لا يقبل الحساب هذه الموافقة. اطلب من ذلك الوصي فتح الرابط والموافقة مرة أخرى.',
  answerElsewhere: 'مكان هذه الإجابة هو المتصفح الذي طلب الاستعادة. انسخها وألصقها هناك.',
  copyAnswer: 'نسخ الإجابة',
  approveTitle: 'يطلب منك شخص استعادة حسابه',
  accountShort: (account: string) => `الحساب ${account}`,
  approveWarning: 'اتصل بالشخص أولًا على رقم لديك من قبل. من أرسل هذا الرابط سيحصل على التحكم في الحساب.',
  checkCodeGuardian: 'يقرؤه الشخص من شاشته. إذا اختلف رقم واحد، فلا توافق.',
  spokeTick: 'تحدثنا والرمز هو نفسه',
  tickFirst: 'اتصل وطابق الرمز ثم ضع علامة في المربع.',
  approveWith: (wallet: string) => `الموافقة باستخدام ${wallet}`,
  approveWithEthereum: 'الموافقة بمحفظة Ethereum',
  approveInWallet: 'وافق في محفظتك. إذا لم يظهر لك الطلب، فافتحها.',
  approveEffect:
    'بعد عدد كافٍ من الموافقات تبدأ سبعة أيام يستطيع فيها أي مالك الإلغاء. محفظتك لا تدفع شيئًا ولا تمنح الوصول إلى أي شيء يخصك.',
  noWalletForLink:
    'لا توجد محفظة في هذا المتصفح. انسخ الرابط وافتحه في متصفح تطبيق محفظتك، أو على الحاسوب الذي فيه محفظتك.',
  notAGuardian:
    'هذه المحفظة ليست وصية على ذلك الحساب، لذا لم تتم الموافقة على شيء. إذا كانت لديك عدة حسابات في محفظتك، فاختر الحساب الوصي وحاول مرة أخرى.',
  requestExpired: (time: string) => `انتهى هذا الطلب: ${time}. اطلب من الشخص إرسال طلب جديد.`,
  requestStale: 'تغيّر الحساب بعد إنشاء هذا الطلب، لذا لم تعد الموافقة عليه ممكنة. اطلب من الشخص إرسال طلب جديد.',
  answerTitle: 'الآن أرسل إجابتك',
  answerCounts: (time: string) =>
    `لا تُحتسب موافقتك إلا عندما تصل إلى الجهاز الذي طلبها. تعمل حتى ${time} ولا يمكن سحبها قبل ذلك.`,
  sendAnswer: 'إرسال الإجابة',
  sendAnswerAgain: 'إرسالها مرة أخرى',
  answerMessage: 'وافقت على استعادة حسابك. افتح هذا الرابط في المتصفح الذي طلبتها منه:',
  answerCopied: 'تم نسخ الإجابة.',
  answerShared: 'تمت مشاركة الإجابة. عندما يؤكد الشخص استلامها، يمكنك إغلاق هذه الصفحة.',
  stepApproved: 'وافق أوصياؤك',
  stepWait: (time: string) => `سبعة أيام انتظار، حتى ${time}`,
  stepComplete: (time: string) => `أكملها هنا قبل ${time}`,
  keepNewKey:
    'المفتاح الجديد موجود في هذا المتصفح فقط، فلا تحذف بياناته. يستطيع أي مالك لا يزال لديه وصول أن يلغي الاستعادة.',
  worksAfterWait: 'يعمل هذا الزر عند انتهاء الانتظار.',
  visitAgainBefore: (time: string) =>
    `افتح هذه الصفحة مرة أخرى قبل ${time}. قد يحذف هذا المتصفح المفتاح إذا لم تزرها لمدة سبعة أيام.`,
  footerOnStarknet: 'حسابك على Starknet',

  // nfts.ts, nft-reads.ts: the NFTs of the account page, and sending one
  nftHeading: 'رموز NFT',
  nftNote:
    'لا يعرض Kamui إلا رموز NFT من المجموعات التي يدرجها، لذا لا يظهر هنا رمز أرسلته إليك مجموعة أخرى دون أن تطلبه. ولا يحمّل صورها: فذلك يخبر من يستضيفها بأنك تنظر إليها.',
  nftShow: 'عرض رموز NFT الخاصة بي',
  nftReadAgain: 'قراءة رموز NFT الخاصة بي مرة أخرى',
  nftReadingAll: 'جارٍ قراءة رموز NFT الخاصة بك…',
  nftNone: 'لم يعثر Kamui على أي رمز NFT لك في المجموعات التي يدرجها.',
  nftNoneHere: 'لم يعثر Kamui على أي رمز NFT لك في هذه المجموعة. إذا كنت تعرف معرّف رمز تملكه، فابحث عنه هنا.',
  nftMayHoldMore: 'ربما تملك هنا رموز NFT أكثر مما عثر عليه Kamui.',
  nftCollectionUnread:
    'لم يتمكن Kamui من قراءة هذه المجموعة، لذا لا يستطيع أن يقول ما تملكه فيها. حاول مرة أخرى بعد بضع دقائق.',
  nftUnnamed: 'مجموعة بلا اسم',
  nftSend: 'إرسال',
  nftSendOne: (name: string, id: string) => `إرسال ${name} ${id}`,
  nftIdNotListed: 'معرّف رمز NFT غير ظاهر في القائمة',
  nftFind: 'البحث عنه',
  nftIdNotWhole: 'معرّف رمز NFT عدد صحيح.',
  nftReadingOne: 'جارٍ قراءة رمز NFT…',
  nftNotHeld: 'لا يملك حسابك رمز NFT هذا.',
  nftSendHeading: 'إرسال رمز NFT',
  nftRowCollection: 'المجموعة',
  nftRowId: 'المعرّف',
  nftRowAmount: 'الكمية',
  nftRowFrom: 'من',
  nftRowFee: 'الرسوم',
  nftFeePaid: 'يدفعها Kamui',
  nftRecipient: 'إرسال إلى (عنوان Starknet)',
  nftAmountHeld: (held: string) => `الكمية (تملك ${held})`,
  nftAmountOfHeld: (amount: string, held: string) => `${amount} من أصل ${held} تملكها`,
  nftReview: 'مراجعة',
  nftAmountWrong: (held: string) => `يجب أن تكون الكمية عددًا صحيحًا من 1 إلى ${held}.`,
  nftCheckingAddress: 'جارٍ التحقق من العنوان…',
  nftNotAnAddress: 'هذا ليس عنوان Starknet. يبدأ العنوان بـ 0x.',
  nftAddressTypo: 'في هذا العنوان خطأ في الكتابة: حروفه الكبيرة لا تطابق بقيته. انسخه مرة أخرى.',
  nftToYourself: 'هذا حسابك أنت. رمز NFT موجود فيه بالفعل.',
  nftToCollection: 'هذا عنوان مجموعة NFT، لا عنوان شخص. أي رمز NFT يُرسل إليه سيضيع.',
  nftToNobody:
    'لا يوجد حساب على هذا العنوان في هذه الشبكة، لذا قد يضيع رمز NFT. تحقق من العنوان. إذا كانت محفظة جديدة، فعلى صاحبها أن يستخدمها مرة واحدة أولًا.',
  nftApproveHeading: 'أتريد إرسال رمز NFT هذا؟',
  nftApproveWarning: 'سيغادر حسابك نهائيًا: لا يستطيع إعادته إلا من يستلمه. قارن العنوان كاملًا بالعنوان الذي أُعطي لك.',
  nftNotAnAccount:
    'لا يفيد هذا العنوان بأنه حساب. إذا كان لتطبيق أو لرمز مميز، فقد يعلق رمز NFT هناك إلى الأبد. لا توافق إلا إذا كنت متأكدًا.',
  nftSending: 'جارٍ إرسال رمز NFT…',
  nftStillHere: 'تمت المعاملة، لكن المجموعة لا تزال تقول إن رمز NFT في حسابك. أعد تحميل الصفحة قبل أن تحاول مرة أخرى.',
  nftSent: (name: string, id: string) => `أُرسل ${name} ${id}.`,
  nftSentSome: (amount: string, name: string, id: string) => `أُرسلت ${amount} من ${name} ${id}.`,
  nftChange: 'تغيير',

  // login-waiting.ts, login.ts: a sign-in that waits, because the owners chose a waiting period
  loginWaitingHeading: 'هذا الجهاز ينتظر الانضمام إلى حسابك',
  loginWaitingUntil: (when: string) =>
    `يجعل هذا الحساب الجهاز الجديد ينتظر قبل انضمامه. يمكن لهذا الجهاز الانضمام ${when}.`,
  loginWaitingReady: (until: string) =>
    `انتهت فترة الانتظار. أكمل إضافة هذا الجهاز قبل ${until}، وإلا فسيلزمك تسجيل الدخول والانتظار مرة أخرى.`,
  loginWaitingKeep:
    'يمكنك إغلاق هذه الصفحة. عد في هذا المتصفح نفسه ولا تمسح بياناته: فهو يحتفظ بالمفتاح الذي أُنشئ لتسجيل الدخول هذا. يستطيع أي جهاز لا يزال مسجَّل الدخول إلغاءه.',
  finishSignIn: 'إكمال تسجيل الدخول',
  finishingSignIn: 'جارٍ إضافة هذا الجهاز إلى حسابك…',
  signInAnotherWay: 'تسجيل الدخول بطريقة أخرى',
  loginWaitEnded:
    'انتهى تسجيل الدخول الذي كان ينتظر على هذا الجهاز قبل أن يكتمل: ألغاه جهاز مسجَّل الدخول، أو تغيّر مالكو الحساب، أو نفد وقته. لم يُضف هذا الجهاز. سجّل الدخول مرة أخرى لبدء انتظار جديد.',
  loginWaitsHere: (when: string) =>
    `يجعل ذلك الحساب الجهاز الجديد ينتظر قبل انضمامه. سجّل الدخول إليه مرة أخرى من هنا للإكمال. ينتهي الانتظار ${when}.`,
  loginSentNotListed: 'أُرسل الطلب لكن الحساب لا يدرج هذا الجهاز بعد. تحقق مرة أخرى بعد قليل.',
  loginNotWaiting:
    'لم يعد هناك تسجيل دخول من هذا الجهاز ينتظر على حسابك، فلم يُرسل أي شيء. أُلغي، أو نفد وقته، أو اكتمل بالفعل. أعد تحميل الصفحة.',
  loginNotReady: 'لم تنتهِ فترة انتظار تسجيل الدخول هذا بعد. لم يُرسل أي شيء.',
  loginRefused:
    'رفض حسابك إضافة هذا الجهاز، فلم يُرسل أي شيء. السبب المعتاد: تغيّر مالكوه في هذه الأثناء. أعد تحميل الصفحة.',
  loginRelayPending: 'لا يزال Kamui يرسل طلبًا سابقًا لتسجيل الدخول هذا. انتظر دقيقة، ثم تحقق مرة أخرى.',
  // recovery-notice.ts: a sign-in that waits, shown to the devices that can cancel it
  loginNoticeHeading: 'جهاز جديد ينتظر الانضمام إلى هذا الحساب',
  loginNoticeStarted: (service: string) => `سجّل شخص ما الدخول بحسابك على ${service} على جهاز جديد.`,
  loginNoticeNotYou: 'إذا لم تكن أنت، فألغِه الآن.',
  loginNoticeAgain: (service: string) =>
    `ألغيت تسجيل دخول من قبل. إذا لم تبدأ هذا أيضًا، فهناك من يستطيع استخدام حسابك على ${service}: غيّر كلمة مروره وسجّل خروج الأجهزة التي لا تعرفها.`,
  cancelLogin: 'إلغاء تسجيل الدخول هذا',
  cancellingLogin: 'جارٍ إلغاء تسجيل الدخول…',
  loginCancelled: 'أُلغي تسجيل الدخول.',
  loginMayStartAgain: 'يمكن بدء تسجيل دخول جديد في أي وقت. سينتظر هو أيضًا، ويمكنك إلغاؤه هنا.',
  loginNotStartedByYou: (service: string) =>
    `إذا لم تبدأه أنت، فهناك من يستطيع استخدام حسابك على ${service}: غيّر كلمة مروره وسجّل خروج الأجهزة التي لا تعرفها.`,
  // login-delay.ts: the waiting period, on the account page
  delayHeading: 'فترة انتظار الأجهزة الجديدة',
  delayNote: (services: string) =>
    `تسجيل الدخول عبر ${services} على جهاز جديد يضيف ذلك الجهاز إلى حسابك فورًا. مع فترة الانتظار ينتظر أولًا، وتعرضه صفحة حسابك، ويستطيع أي جهاز مسجَّل الدخول إلغاءه. لا يؤثر ذلك في مفاتيح المرور التي أضفتها من قبل.`,
  delayCost:
    'إذا فقدت كل أجهزتك ومفاتيح مرورك، فستنتظر أنت أيضًا هذه المدة. ومن يملك أحد مفاتيحك يستطيع إلغاء تسجيل دخولك ومنعك من العودة. لا يرسل Kamui أي رسالة عندما ينتظر تسجيل دخول: افتح هذه الصفحة لتراه.',
  delayNow: (period: string) => `ينتظر الجهاز الجديد ${period}.`,
  delayNowNone: 'لا توجد فترة انتظار: ينضم الجهاز الجديد فورًا.',
  delayNext: (period: string, when: string) =>
    `يتغير هذا إلى ${period} ${when}. إضافة مالك أو إزالته قبل ذلك تلغي هذا التغيير.`,
  delayNextNone: (when: string) => `تُزال فترة الانتظار ${when}. إضافة مالك أو إزالته قبل ذلك تلغي هذا التغيير.`,
  delayDrop: 'التراجع عن هذا التغيير',
  delayDropped: 'تم التراجع عن تغيير فترة الانتظار.',
  delayChoice: (period: string) => `الانتظار ${period}`,
  delayChoiceNone: 'بدون فترة انتظار',
  delayQuestion: (period: string, notice: string) =>
    `أتريد أن ينتظر الجهاز الجديد ${period} قبل انضمامه إلى حسابك؟ يسري هذا التغيير بعد ${notice}.`,
  delayQuestionNone: (notice: string) =>
    `أتريد السماح للجهاز الجديد بالانضمام إلى حسابك فورًا؟ يسري هذا التغيير بعد ${notice}.`,
  delayChanging: 'جارٍ تغيير فترة الانتظار…',
  delayRequested: (notice: string) => `تتغير فترة الانتظار بعد ${notice}. حتى ذلك الحين يمكنك التراجع عن التغيير.`,
  delayDroppedByOwners: 'ويلغي ذلك أيضًا تغيير فترة الانتظار الذي طلبته.',
  // home.ts: keeping the sessions when an owner is added
  addPasskeyChoice:
    'أتريد إضافة مفتاح مرور إلى حسابك؟ يمكن أن تبقى مواقعك متصلة. أنهِ جلساتها إذا كنت تظن أن شخصًا آخر استخدم حسابك.',
  addWalletChoice: (wallet: string) =>
    `أتريد إضافة ${wallet} مالكًا لحسابك؟ ستطلب منك التوقيع مرة واحدة. يمكن أن تبقى مواقعك متصلة. أنهِ جلساتها إذا كنت تظن أن شخصًا آخر استخدم حسابك.`,
  addEthereumChoice:
    'أتريد إضافة محفظة Ethereum الخاصة بك مالكًا لحسابك؟ ستطلب منك توقيع رسالة مرة واحدة. يمكن أن تبقى مواقعك متصلة. أنهِ جلساتها إذا كنت تظن أن شخصًا آخر استخدم حسابك.',
  addAndEndSessions: 'الإضافة وإنهاء كل الجلسات',
  addAndKeepSessions: 'الإضافة والإبقاء على الجلسات',
  passkeyLivesOnChoice:
    'يوجد مفتاح المرور على هذا الجهاز، أو على مفتاح أمان، أو على هاتفك، أو في مدير كلمات المرور، ويسجّل دخولك على جهاز آخر فورًا. عند إضافة مفتاح مرور تختار ما إذا كانت الجلسات على حسابك ستنتهي.',
  walletIsOwnerChoice:
    'المحفظة التي تضيفها تصبح مالكًا: تستطيع الموافقة على الجلسات، والتوقيع عن حسابك، وإزالة المالكين الآخرين. عند إضافة محفظة تختار ما إذا كانت الجلسات على حسابك ستنتهي.',

  // guardian-invite.ts: a friend becomes a guardian from their own device
  inviteGuardian: 'دعوة وصي',
  inviteIntro:
    'أرسل هذا الرابط إلى شخص تثق به. يحتاج إلى محفظة Starknet أو Ethereum. يمكنك إرسال الرابط نفسه إلى عدة أشخاص.',
  inviteNext: 'يرسل إليك كل منهم إجابة. افتحها هنا لإضافته.',
  shareInvitation: 'مشاركة الدعوة',
  shareInvitationAgain: 'مشاركتها مرة أخرى',
  inviteMessage: (account: string) =>
    `أود أن تكون وصيًا على حسابي في Kamui ${account}. إذا فقدت الوصول، يمكنك مساعدتي على العودة. احتفظ بهذه الرسالة: فيها عنوان حسابي.`,
  invitedTitle: 'هل تقبل أن تكون وصيًا على هذا الحساب؟',
  invitedText:
    'إذا فقد صاحب الحساب الوصول، يمكنك الموافقة على منحه مفتاحًا جديدًا. لا يمكنك نقل أي شيء من الحساب. استخدم محفظة ستحتفظ بها.',
  invitedSigns: 'توقّع محفظتك رسالة واحدة لإثبات أنها تستطيع الموافقة. ولا تدفع شيئًا.',
  invitedTooLate: 'لدى هذا الحساب بالفعل أكبر عدد ممكن من الأوصياء.',
  invitedNeedsStarknet: 'يقبل هذا الحساب محافظ Starknet فقط أوصياء. انسخ الرابط وافتحه في متصفح فيه واحدة.',
  invitedAlready: 'هذه المحفظة وصية على ذلك الحساب بالفعل. لا يلزمك فعل شيء آخر.',
  invitedIsOwner: 'هذه المحفظة مالكة لذلك الحساب، ولا يمكن للمالك أن يكون وصيًا أيضًا. استخدم محفظة أخرى.',
  acceptWith: (wallet: string) => `القبول باستخدام ${wallet}`,
  acceptWithEthereum: 'القبول بمحفظة Ethereum',
  acceptMessage: 'أقبل أن أكون وصيًا على حسابك. افتح هذا الرابط حيث سجّلت الدخول إلى Kamui:',
  acceptedText: 'تصبح وصيًا عندما يضيفك صاحب الحساب ثم ينهي الإضافة بعد 48 ساعة. احتفظ بهذه المحفظة وبهذه الرسالة.',
  checkCodeFriend: 'اقرأه لمن دعاك. يجب أن يرى الرمز نفسه.',
  addFriendTitle: 'هل تضيف هذا الوصي؟',
  checkCodeOwner: 'يرى الوصي الرمز نفسه. طابقاه في مكالمة حتى لا يحل أحد محله.',
  addFriend: 'إضافة وصي',
  addFriendEffect: 'تنهي الإضافة هنا بعد 48 ساعة. ومنذ ذلك الحين يمكنه الموافقة على استعادة حسابك.',
  acceptanceElsewhere:
    'تخص هذه الإجابة المكان الذي سجّلت فيه الدخول إلى ذلك الحساب. سجّل الدخول هنا وافتح الرابط مرة أخرى، أو انسخه وافتحه هناك.',
  friendAlreadyProposed: 'هذا الوصي مقترح بالفعل. أكمل إضافته في صفحة حسابك بعد انتهاء 48 ساعة.',
  oneIsEnough: (count: string) =>
    `يستطيع أي وصي من أوصيائك (العدد: ${count}) بدء الاستعادة وحده. يمكنك أدناه اشتراط موافقة عدد أكبر.`,
};
