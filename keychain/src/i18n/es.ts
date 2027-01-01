// The keychain in Spanish: neutral Latin American Spanish (Mexico first). Imperatives with tú, never
// usted; no exclamation marks and no blame on the reader. The idea is translated, not the word
// (skills/build-on-kamui/references/vocabulary.md). Every key is en.ts's.
import type { Strings } from './strings';

export const es: Strings = {
  // ui.ts
  networkMainnet: 'Starknet mainnet',
  networkSepolia: 'Starknet Sepolia (red de pruebas)',
  networkOther: (chainId: string) => `Starknet (${chainId})`,
  transactionWord: 'Transacción',
  copy: 'Copiar',
  addressCopied: 'Dirección copiada.',
  details: 'Detalles',
  confirm: 'Confirmar',
  cancel: 'Cancelar',
  kindDeviceKey: 'clave de dispositivo',
  kindPasskey: 'llave de acceso',
  kindStarknetWallet: 'billetera de Starknet',
  kindEthereumWallet: 'billetera de Ethereum',
  kindUnknown: 'firmante desconocido',

  // request.ts, main.ts, context.ts
  backToSite: (host: string) => `Volver a ${host}`,
  loading: 'Cargando…',
  deviceLostAccess: 'Este dispositivo ya no tiene acceso a tu cuenta. Inicia sesión otra vez para volver a agregarlo.',
  passkeyNoLongerOwner:
    'Esta llave de acceso ya no es propietaria de tu cuenta. Inicia sesión de otra forma, o con una llave de acceso que todavía lo sea.',
  signInCancelled: 'Inicio de sesión cancelado',
  somethingWentWrong: 'Algo salió mal',
  goBackToSite: 'Volver al sitio',
  startAgain: 'Empezar de nuevo',
  reload: 'Recargar',
  googleOrApple: 'Google o Apple',

  // time.ts
  now: 'ahora',
  inMinutes: (count: number, n: string) => `en ${n} ${count === 1 ? 'minuto' : 'minutos'}`,
  inHours: (count: number, n: string) => `en ${n} ${count === 1 ? 'hora' : 'horas'}`,
  inDays: (count: number, n: string) => `en ${n} ${count === 1 ? 'día' : 'días'}`,
  momentWithTime: (relative: string, time: string) => `${relative} (${time})`,
  oneHour: 'hora',
  oneMinute: 'minuto',
  days: (count: number, n: string) => `${n} ${count === 1 ? 'día' : 'días'}`,
  hours: (count: number, n: string) => `${n} ${count === 1 ? 'hora' : 'horas'}`,
  minutes: (count: number, n: string) => `${n} ${count === 1 ? 'minuto' : 'minutos'}`,
  dayAtTime: (day: string, time: string) => `${day} a ${/^\D*0?1:/.test(time) ? 'la' : 'las'} ${time}`,
  seconds: (count: number, n: string) => `${n} ${count === 1 ? 'segundo' : 'segundos'}`,
  elapsedSeconds: (s: string) => `${s} s`,
  elapsedMinutesSeconds: (min: string, s: string) => `${min} min ${s} s`,
  elapsedMinutes: (min: string) => `${min} min`,
  elapsedHoursMinutes: (h: string, min: string) => `${h} h ${min} min`,
  elapsedHours: (h: string) => `${h} h`,
  sessionCount: (count: number, n: string) => `${n} ${count === 1 ? 'sesión' : 'sesiones'}`,
  permissionCount: (count: number, n: string) => `${n} ${count === 1 ? 'permiso' : 'permisos'}`,
  guardianCount: (count: number, n: string) => `${n} ${count === 1 ? 'guardián' : 'guardianes'}`,

  // tokens.ts, presets.ts
  tokenUnidentified: 'no identificado',
  amountUnlimited: 'una cantidad ilimitada',
  amountUnlimitedOf: (symbol: string) => `una cantidad ilimitada de ${symbol}`,
  amountUnits: (amount: string) => `${amount} unidades`,
  amountEvery: (amount: string, period: string) => `${amount} cada ${period}`,
  tokenCaution:
    'Kamui no pudo identificar este token, así que la cantidad se muestra en su unidad más pequeña y puede ser mucho mayor o menor de lo que parece.',
  limitUntil: 'Hasta',
  limitUntilExpired: (time: string) => `${time} (vencida)`,
  limitUntilIn: (time: string, relative: string) => `${time} (${relative})`,
  limitTransactions: 'Transacciones',
  limitTransactionsSponsored: (calls: string) => `hasta ${calls}, todas pagadas por Kamui`,
  limitTransactionsBoth: (calls: string) => `hasta ${calls} pagadas por Kamui, y ${calls} pagadas por tu cuenta`,
  limitFees: 'Comisiones desde tu cuenta',
  limitFeesNone: 'ninguna: Kamui paga cada transacción',
  limitFeesAtMost: (amount: string) => `hasta ${amount} por transacción`,
  columnToken: 'Token',
  columnPerCall: 'Por llamada',
  columnPerPeriod: 'Por periodo',
  columnContract: 'Contrato',
  columnFunction: 'Función',
  columnWhatItDoes: 'Qué hace',
  unnamedContract: 'Contrato sin nombre',
  notInReviewedPreset: 'No está en la descripción revisada.',

  // explain.ts
  tryLater: 'Vuelve a intentarlo en unos minutos.',
  tryAgainLater: 'Vuelve a intentarlo más tarde.',
  tryAgainWhen: (when: string) => `Vuelve a intentarlo ${when}.`,
  serviceSilent:
    'El servicio de Kamui no respondió. La solicitud pudo haberse enviado o no: espera un momento, recarga la página y revisa antes de volver a intentarlo.',
  signatureRefused:
    'Tu cuenta no aceptó la firma de este dispositivo. Si cambiaste tu cuenta desde otro dispositivo, recarga esta página y vuelve a intentarlo; si no, inicia sesión otra vez.',
  alreadySent:
    'Esta solicitud ya se envió una vez. Recarga la página para ver si se completó antes de volver a intentarlo.',
  cannotRead: 'El servicio de Kamui no pudo leer lo que envió esta página. Recarga la página y vuelve a intentarlo.',
  outOfDate: 'Recarga la página; si sigue pasando, este sitio no está actualizado.',
  capKamuiPaid: 'Kamui ya pagó todas las transacciones que puede por ahora.',
  capAccountPaid: 'Kamui ya pagó todas las transacciones de tu cuenta que permite por ahora.',
  capNftPaid: 'No se envió nada. Kamui ya pagó todos los envíos de NFT que puede por hoy. Vuelve a intentarlo mañana.',
  capAccountNftPaid:
    'No se envió nada. Kamui ya pagó todos los envíos de NFT de tu cuenta que permite en un día. Vuelve a intentarlo mañana.',
  payFeeQuestion: (about: string, most: string) =>
    `O paga tú la comisión de la red ahora, desde tu cuenta: unos ${about}, y nunca más de ${most}.`,
  yesPayFee: (most: string) => `Pagar hasta ${most}`,
  payingFee: 'Enviando, con la comisión pagada por tu cuenta…',
  payFeeTooLate: 'La respuesta tardó demasiado. No se envió nada y no pagaste nada. Vuelve a intentarlo.',
  payFeeUncertain:
    'Starknet no confirmó que recibió la transacción. Todavía puede completarse: espera un momento, recarga la página y revisa antes de volver a intentarlo.',
  capDeploy: 'Kamui ya creó todas las cuentas que puede por ahora. Vuelve a intentarlo en una hora.',
  deployDisabled: 'Kamui no está creando cuentas nuevas en este momento. Vuelve a intentarlo más tarde.',
  keyNotInRegistry:
    'Kamui todavía no puede crear tu cuenta: tu servicio de inicio de sesión usa una clave nueva que Kamui aún no registró. No se creó nada. Vuelve a intentarlo más tarde.',
  payingPaused: 'Kamui pausó el pago de transacciones. Vuelve a intentarlo más tarde.',
  feesTooHigh:
    'Las comisiones de Starknet están más altas de lo que Kamui paga por una transacción. Vuelve a intentarlo cuando Starknet esté más tranquilo.',
  notReadyToPay: 'El servicio de Kamui no está listo para pagar transacciones en este momento. No se envió nada.',
  notReadyToAddDevices:
    'El servicio de Kamui no está listo para agregar dispositivos en este momento. No se envió nada.',
  refusedAsSent:
    'El servicio de Kamui no aceptó pagar esta transacción tal como se envió. No se envió nada. Recarga la página y vuelve a intentarlo.',
  wrongClass:
    'Tu cuenta usa una versión de Kamui distinta a la de este sitio, así que este sitio no puede actuar por ella. Usa el sitio hecho para la versión de tu cuenta.',
  accountNotDeployed:
    'Tu cuenta todavía no existe en Starknet, así que no se puede enviar nada desde ella. Si acabas de crearla, espera un minuto y recarga la página.',
  callNotSponsored:
    'Kamui no paga este tipo de transacción para este sitio. El sitio tiene que pagarla, o pedirle a Kamui que la permita.',
  appNotSetUp:
    'Este sitio no está configurado para que Kamui pague sus transacciones. Avísale al sitio; no se envió nada.',
  presetsUnavailable: 'El servicio de Kamui no pudo cargar sus descripciones revisadas de sitios.',
  rateLimited: 'Llegaron demasiadas solicitudes a Kamui en poco tiempo. Espera un minuto y vuelve a intentarlo.',
  rpcError:
    'Tu cuenta o Starknet rechazó este cambio, así que nada cambió. Si otro dispositivo cambió tu cuenta mientras tanto, recarga la página y vuelve a intentarlo.',
  internalFailure: 'Algo falló dentro del servicio de Kamui.',
  notOffered: 'Esta página le pidió al servicio de Kamui algo que no ofrece.',
  walletCallNotAllowed: 'Kamui solo paga cambios a tu propia cuenta, y esto era otra cosa. No se envió nada.',
  walletOutsideWindow:
    'Esta solicitud tardó demasiado en llegar a Kamui y venció. Revisa que el reloj de este dispositivo esté bien y vuelve a intentarlo.',
  walletChainMismatch: 'El servicio de Kamui está conectado a otra red de Starknet que este sitio. No se envió nada.',
  walletSubmissionUncertain:
    'Kamui envió la transacción pero no recibió su comprobante. Espera un momento y recarga la página para ver si se completó antes de volver a intentarlo.',
  sweepToken:
    'Kamui solo mueve los tokens de su lista (STRK, ETH y los que agregó quien opera el servicio), y esta transacción nombraba otro. No se envió nada.',
  sweepFromCurrentClass:
    'Tu cuenta ya usa la versión actual de Kamui, así que no hay nada que mover. No se envió nada.',
  sweepRecipient:
    'Kamui paga por mover fondos solo hacia tu propia cuenta nueva, y esta transacción los enviaba a otro lugar. No se envió nada.',
  sweepRecipientNotDeployed:
    'Tu cuenta nueva todavía no existe en Starknet, así que no se puede mover nada a ella. Créala primero y luego vuelve a intentarlo.',
  legacyClassNotDeployable:
    'Esta cuenta usa una versión anterior de Kamui, y ya no se crean cuentas de esa versión. Inicia sesión en la cuenta que ya tienes, o crea una en la versión actual.',
  // Sending an NFT, paid by Kamui
  nftNotListed:
    'Kamui solo paga el envío de los NFT de las colecciones de su lista, y esta no está en su lista ahora. No se envió nada.',
  // Upgrading the account, paid by Kamui
  upgradesDisabled: 'Kamui no está pagando actualizaciones de cuentas en esta red en este momento. No se envió nada.',
  upgradeRefused: 'Tu cuenta no se puede actualizar a esta versión. Se queda en su versión actual.',
  upgradeNotPending: 'Esta actualización ya no está abierta. Recarga la página.',
  tokenExpired: 'Tu inicio de sesión tardó demasiado y venció. Inicia sesión otra vez.',
  tokenTooOld: 'Tu inicio de sesión es demasiado antiguo para usarse. Inicia sesión otra vez.',
  tokenNotYetValid:
    'No se pudo verificar tu inicio de sesión porque el reloj de este dispositivo parece estar mal. Revisa la hora y luego inicia sesión otra vez.',
  earlierSignInProcessing:
    'Kamui todavía está procesando un inicio de sesión anterior en tu cuenta. Puede tardar 10 minutos o más. Vuelve a iniciar sesión más tarde.',
  jobConflict: 'Kamui no pudo relacionar esta solicitud con tu inicio de sesión. Inicia sesión otra vez.',
  recoveryInterrupted: 'Agregar este dispositivo se interrumpió del lado de Kamui. Inicia sesión otra vez.',
  recoverySuperseded: 'Otro inicio de sesión reemplazó a este. Inicia sesión otra vez.',
  recoveryReverted:
    'Starknet rechazó agregar este dispositivo a tu cuenta. Inicia sesión otra vez; si pasa dos veces, es posible que tu cuenta haya cambiado mientras tanto.',
  recoveryJobNotFound:
    'Kamui perdió el rastro de este inicio de sesión. Puede que se haya completado: recarga la página e inicia sesión otra vez solo si este dispositivo no tiene la sesión iniciada.',
  couldNotVerifySignIn: 'Kamui no pudo verificar tu inicio de sesión. Inicia sesión otra vez.',
  recoveryInvalidProof:
    'Starknet no aceptó la comprobación de Kamui de tu inicio de sesión, así que este dispositivo no se agregó. El problema puede estar del lado de Kamui: si volver a iniciar sesión también falla, inténtalo más tarde.',
  proofTooRecent:
    'Kamui todavía no pudo verificar tu inicio de sesión. Espera un minuto y luego inicia sesión otra vez.',
  recoveryJobsFull: 'Kamui está ocupado agregando otros dispositivos en este momento.',
  cannotSignInHere: 'Este sitio no puede iniciar sesión en el servicio de Kamui para esta red.',
  issuerNotAccepted:
    'Este inicio de sesión viene de un servicio que Kamui no acepta aquí. Inicia sesión con los botones de esta página.',
  wrongAudience: 'Este inicio de sesión se hizo para otro sitio. Inicia sesión con los botones de esta página.',
  badJwt: 'Kamui no pudo leer tu inicio de sesión.',
  unknownKid: 'Kamui no pudo verificar la respuesta de tu servicio de inicio de sesión.',
  jwksUnavailable: 'Kamui no pudo comunicarse con tu servicio de inicio de sesión para verificarlo.',
  originNotAllowed: 'Este sitio no tiene permitido usar el servicio de inicio de sesión de Kamui.',
  guardianRefused:
    'Tu cuenta rechazó este paso de la recuperación, así que no se envió nada. Las razones habituales: se inició una recuperación hace menos de 12 horas, el periodo de espera todavía no termina, o la cuenta cambió desde que los guardianes aprobaron.',
  guardianRelayPending:
    'Kamui todavía está enviando una solicitud anterior de esta recuperación. Espera un minuto y vuelve a revisar.',
  guardianStateUnreadable: 'Kamui no pudo leer tu cuenta en Starknet. No se envió nada.',
  revertInvalidSession:
    'Tu cuenta ya no acepta este permiso de sesión: venció, se revocó, o terminó cuando cambió un propietario. Vuelve a conectarte al sitio.',
  revertExpired: 'Esta solicitud venció antes de que Starknet la ejecutara. Vuelve a intentarlo.',
  revertNotYetValid:
    'Esta solicitud todavía no es válida. Revisa que el reloj de este dispositivo esté bien y vuelve a intentarlo.',
  revertAlreadyOwner: 'Esa clave ya es propietaria de tu cuenta.',
  revertOwnerIsGuardian:
    'Esa billetera es guardián de tu cuenta, y un guardián no puede ser también propietario. Quítala primero como guardián.',
  revertGuardianIsOwner: 'Esa billetera es propietaria de tu cuenta, y un propietario no puede ser también guardián.',
  revertAlreadyGuardian: 'Esa billetera ya es guardián de tu cuenta.',
  revertLastOwner: 'Tu cuenta debe conservar al menos un propietario, así que este no se puede quitar.',
  revertOwnersFull: 'Tu cuenta ya tiene todos los propietarios que admite. Quita uno primero.',
  revertGuardiansFull: 'Tu cuenta ya tiene todos los guardianes que admite. Quita uno primero.',
  revertNotOwner: 'Esa clave ya no es propietaria de tu cuenta. Recarga la página.',
  revertTooSoon: 'Se inició una recuperación de esta cuenta hace menos de 12 horas. Espera antes de iniciar otra.',
  revertLastGuardian:
    'Este es tu último guardián, así que quitarlo tarda 48 horas desde que lo propusiste. Vuelve a intentarlo entonces.',
  revertGuardiansChanged:
    'Tus guardianes cambiaron desde que se propuso esto, así que ya no se puede completar. Vuelve a proponerlo.',
  revertNotReady: 'El periodo de espera todavía no termina en Starknet. Vuelve a intentarlo en unos minutos.',
  revertStateChanged:
    'Tu cuenta cambió desde que se propuso esto, así que ya no se puede completar. Vuelve a proponerlo.',
  revertRecoveryPending: 'Ya hay una recuperación de esta cuenta en curso.',
  revertBadApprovals: 'Tu cuenta no aceptó las aprobaciones de los guardianes. Pídeles que vuelvan a aprobar.',
  revertWindowClosed: 'Se acabó el tiempo para completar esta recuperación.',
  revertNotExpired: 'Esta recuperación todavía no vence, así que no se puede borrar.',
  revertNoRecovery: 'No hay ninguna recuperación en curso en esta cuenta. Recarga la página.',
  revertThreshold: 'Tu cuenta rechazó ese número de guardianes. Recarga la página y vuelve a revisar los guardianes.',
  revertProposalExpired: 'Esta propuesta venció antes de completarse. Vuelve a proponerla.',
  revertProposalClosed: 'Esta propuesta ya no está abierta. Recarga la página.',
  revertAlreadyProposed: 'Este cambio ya está propuesto. Recarga la página.',
  revertSpendingLimit: 'Tu cuenta rechazó esto porque supera un límite de gasto.',
  revertSession: 'Tu cuenta rechazó este cambio a un permiso de sesión.',
  provingCancelled:
    'Detuviste el inicio de sesión antes de que terminara. No cambió nada; inicia sesión otra vez cuando quieras.',
  provingTimedOut:
    'Verificar tu inicio de sesión en este navegador tardó demasiado y se detuvo. Inicia sesión otra vez; funciona mejor en una computadora con memoria libre.',
  provingOutOfMemory:
    'Este dispositivo se quedó sin memoria mientras verificaba tu inicio de sesión, y la verificación se detuvo. Este dispositivo no se agregó a tu cuenta. Cierra otras pestañas y aplicaciones e inicia sesión otra vez, o inicia sesión en una computadora.',
  provingSignInStale:
    'Tu cuenta cambió después de que empezaste este inicio de sesión, así que ya no se puede usar. Este dispositivo no se agregó a tu cuenta. Inicia sesión otra vez.',
  provingFailed:
    'Kamui no pudo verificar tu inicio de sesión en este navegador. Inicia sesión otra vez; funciona mejor en una computadora con memoria libre.',
  provingTokenTooShort: 'Tu inicio de sesión vencería antes de que Kamui pudiera verificarlo. Inicia sesión otra vez.',
  provingNeedsDesktop:
    'Iniciar sesión en un dispositivo nuevo funciona en una versión reciente de Chrome, Edge, Firefox o Safari en una computadora con al menos 8 GB de memoria. Abre esta página ahí, o inicia sesión con una llave de acceso que ya hayas agregado.',
  provingNotSetUp:
    'Este sitio no puede agregar dispositivos nuevos en este momento: no está configurado para verificar inicios de sesión. Avísale al sitio.',
  passkeyCancelled: 'Cancelaste, o la solicitud de la llave de acceso se agotó. Vuelve a intentarlo cuando quieras.',
  passkeyInterrupted: 'La solicitud de la llave de acceso se interrumpió. Vuelve a intentarlo.',
  passkeyAlreadyRegistered:
    'Esta llave de acceso ya está registrada en este dispositivo para tu cuenta. No se agregó nada.',
  passkeyNotAllowedHere:
    'Este navegador no permite llaves de acceso para este sitio desde aquí. Abre Kamui en su propia pestaña y vuelve a intentarlo.',
  passkeyUnsupported:
    'Este navegador o dispositivo no puede crear el tipo de llave de acceso que Kamui necesita. Prueba otro dispositivo, una llave de seguridad o un administrador de contraseñas que sincronice llaves de acceso.',
  storageFull:
    'Este navegador no tiene espacio para guardar los datos de Kamui. Libera algo de espacio, o permite los datos de este sitio, y vuelve a intentarlo.',
  deviceFailed: 'Tu dispositivo o llave de seguridad falló sin decir por qué. Vuelve a intentarlo.',
  accountRefusedTransaction:
    'Tu cuenta rechazó esta transacción, así que nada cambió. Si otro dispositivo cambió tu cuenta mientras tanto, recarga la página y vuelve a intentarlo.',
  serviceRefused: 'El servicio de Kamui rechazó esta solicitud. Recarga la página y vuelve a intentarlo.',
  cannotPayForThis: 'Esta página le pidió a Kamui que pagara algo que no puede pagar.',
  refusedToSend: 'El servicio de Kamui no aceptó enviar esto.',
  addingTooLong:
    'El servicio de Kamui está tardando demasiado en agregar este dispositivo. Todavía puede completarse: espera unos minutos y recarga la página antes de volver a iniciar sesión.',
  addingUnreachable:
    'No se pudo contactar al servicio de Kamui. Agregar este dispositivo todavía puede completarse: espera unos minutos y recarga la página antes de volver a iniciar sesión.',
  unreadableAnswer: 'El servicio de Kamui respondió de una forma que esta página no pudo leer.',
  addingSilent:
    'El servicio de Kamui no respondió. Agregar este dispositivo todavía puede completarse: espera unos minutos y recarga la página antes de volver a iniciar sesión.',
  couldNotAddDevice: 'El servicio de Kamui no pudo agregar este dispositivo.',
  pepperAlternative:
    'Si tienes un archivo de recuperación, elígelo en la página de inicio de sesión y vuelve a iniciar sesión.',
  pepperUnreadable: 'La búsqueda de cuentas de Kamui respondió de una forma que esta página no pudo leer.',
  pepperTimeout: 'La búsqueda de cuentas de Kamui no respondió a tiempo. No cambió nada. Inicia sesión otra vez.',
  pepperRateLimited:
    'Llegaron demasiados inicios de sesión a la búsqueda de cuentas de Kamui en poco tiempo. Espera un minuto e inicia sesión otra vez.',
  pepperDown: 'La búsqueda de cuentas de Kamui no está respondiendo.',
  pepperRefused: 'La búsqueda de cuentas de Kamui rechazó este inicio de sesión. Inicia sesión otra vez.',
  proverOwnersChanged: 'Tu cuenta cambió mientras se agregaba este dispositivo. Empieza un inicio de sesión nuevo.',
  proverMismatch:
    'Este inicio de sesión no corresponde a la cuenta que Kamui esperaba. Recarga la página e inicia sesión otra vez.',
  proverNoProfile: 'Este sitio no puede verificar inicios de sesión para esta red.',
  proverProvider:
    'Kamui no puede verificar inicios de sesión de este proveedor de cuentas en este momento. Vuelve a intentarlo más tarde.',
  proverFailed:
    'Kamui no pudo verificar tu inicio de sesión en este navegador. Empieza un inicio de sesión nuevo; si vuelve a pasar, usa una computadora con suficiente memoria libre.',
  loginCancelledAt: (who: string) => `Cancelaste el inicio de sesión en ${who}. No cambió nada.`,
  loginIssuerFailed: (who: string) =>
    `${who} no pudo completar el inicio de sesión. Vuelve a intentarlo; si sigue pasando, prueba con otra cuenta.`,
  loginStateMismatch:
    'Esta respuesta de inicio de sesión no corresponde al inicio de sesión que empezó en este dispositivo. Empieza de nuevo desde esta página.',
  loginUnreadable: 'El servicio de inicio de sesión respondió algo que Kamui no pudo leer. Vuelve a intentarlo.',
  loginNotListedYet:
    'Kamui envió la solicitud para agregar este dispositivo, pero tu cuenta todavía no lo muestra. Espera un minuto y recarga la página; si este dispositivo sigue sin sesión, inicia sesión otra vez.',
  recoveryFileNotYours:
    'Este archivo de recuperación no pertenece a la cuenta con la que iniciaste sesión. No cambió nada. Empieza de nuevo con el archivo correcto, o sin archivo.',
  loginIncomplete: 'No se pudo completar el inicio de sesión. Empieza de nuevo desde esta página.',
  siteAdvice: 'Vuelve al sitio y vuelve a intentarlo; si sigue pasando, el sitio tiene un error.',
  requestNotHttps:
    'El sitio le pidió a Kamui que respondiera en una dirección que no es https, algo que Kamui nunca hace. Avísale al sitio; no se aprobó nada.',
  requestNoSender:
    'Kamui no puede saber qué sitio envió esta solicitud. Empieza de nuevo desde el sitio mismo, no desde un marcador ni un enlace pegado. Si vuelve a pasar, puede que una extensión de privacidad o un ajuste del navegador oculte el sitio: permítelo para este sitio o usa otro navegador. Si eso no ayuda, avísale al sitio: la causa puede ser su política de referrer.',
  requestWrongSender:
    'Esta solicitud no la envió el sitio que nombra, así que Kamui la rechazó. Vuelve al sitio y vuelve a intentarlo.',
  requestTooManyCalls: (calls: string) =>
    `El sitio pidió más de ${calls} llamadas en una sola transacción, algo que Kamui no aprueba. Avísale al sitio.`,
  requestBadMessage: 'El sitio pidió un tipo de firma que Kamui no hace. Avísale al sitio; no se firmó nada.',
  requestMessageTooLarge:
    'El mensaje que el sitio te pidió firmar es demasiado grande para que Kamui te lo muestre, así que Kamui no lo firmará.',
  requestVersion:
    'Este sitio usa una versión de Kamui que esta página no entiende. El sitio tiene que actualizarse; no se aprobó nada.',
  popupBlocked:
    'El navegador bloqueó la ventana de Kamui. Permite las ventanas emergentes para este sitio y vuelve a intentarlo.',
  youCancelled: 'Cancelaste. No cambió nada.',
  requestUnreadable: 'No se pudo leer la solicitud que envió este sitio, así que no se aprobó nada.',
  signerNoUserVerification:
    'La llave de acceso no confirmó que eras tú (sin PIN, huella ni reconocimiento facial). Vuelve a intentarlo y completa la verificación.',
  signerOtherSite:
    'Esta llave de acceso respondió para otro sitio, así que Kamui no puede usar su firma aquí. Abre Kamui en su propia pestaña y vuelve a intentarlo.',
  signerOtherPasskey:
    'Tu dispositivo respondió con una llave de acceso distinta a la que usa para firmar aquí. Elige la llave de acceso de esta cuenta.',
  signerNoPasskey: 'Este navegador no devolvió una llave de acceso. Vuelve a intentarlo, o usa otro navegador.',
  signerAlgorithm:
    'Este dispositivo creó un tipo de llave de acceso que Kamui no puede usar. Prueba otro dispositivo, una llave de seguridad o un administrador de contraseñas que sincronice llaves de acceso.',
  signerOtherAccount:
    'Tu billetera tiene seleccionada una cuenta distinta a la que empezó esto. Vuelve a seleccionarla y reintenta.',
  signerUnsupported:
    'Tu billetera firmó de una forma que Kamui no puede usar. No se admiten cuentas con guardián, con firmante de hardware o con varios firmantes.',
  signerNoSignature: 'Tu billetera no devolvió ninguna firma. Vuelve a intentarlo.',
  signerMismatch:
    'La firma de la billetera no corresponde a su cuenta. Revisa qué cuenta está seleccionada en la billetera y vuelve a intentarlo.',
  signerFailed: 'La firma no se pudo verificar. Vuelve a intentarlo.',
  storageUnavailable:
    'Este navegador no deja que Kamui guarde nada para este sitio, así que no puede iniciar tu sesión aquí. Permite los datos de este sitio, o abre Kamui fuera de una ventana privada, y luego recarga la página.',
  storageBroken:
    'El almacenamiento de este navegador para Kamui no funciona en este momento: una ventana privada, o un navegador con poco espacio, puede causarlo. Abre Kamui en una ventana normal, o libera espacio, y luego recarga la página.',
  configUnreachable:
    'Kamui no pudo conectarse a su propio sitio para cargar su configuración. Revisa tu conexión y luego recarga la página.',
  configFailed:
    'Kamui no pudo cargar la configuración de este sitio, así que no se puede mostrar nada. Recarga la página; si sigue pasando, el sitio no está disponible.',
  relaySilent:
    'El servicio de Kamui no respondió. La solicitud de recuperación todavía puede estar en camino; esta página conserva la clave nueva y revisa la cuenta.',
  relayNotSent: 'La recuperación no se envió.',
  relayRefused: 'La recuperación no se envió: el servicio de Kamui la rechazó.',
  registryUnreachable:
    'Kamui no pudo consultar su lista de tus sesiones. La sesión en sí no se ve afectada. Recarga la página para volver a intentarlo.',
  couldNotFinishDetails:
    'Kamui no pudo terminar esto. Vuelve a intentarlo; si sigue pasando, los detalles de abajo dicen por qué.',
  nodeBusy:
    'El nodo de Starknet está ocupado en este momento (demasiadas solicitudes). Espera un momento y vuelve a intentarlo.',
  contractNotFound: 'Esa cuenta no existe en esta red.',
  starknetRefusedCall:
    'Starknet rechazó esta llamada. Si cambiaste tu cuenta desde otro dispositivo, recarga la página y vuelve a intentarlo.',
  starknetUnreachable: 'No se pudo conectar con Starknet en este momento. Vuelve a intentarlo en un momento.',
  browserProblem: (name: string) =>
    `El navegador informó un problema (${name}). Recarga la página y vuelve a intentarlo.`,
  walletCancelled: 'Cancelaste en tu billetera. No cambió nada.',
  acceptedButRefused:
    'Starknet aceptó la transacción, pero tu cuenta rechazó el cambio, así que nada cambió. Si otro dispositivo cambió tu cuenta mientras tanto, recarga la página y vuelve a intentarlo.',
  verifierFilesFailed:
    'El navegador no pudo cargar los archivos que Kamui necesita para verificar tu inicio de sesión. Recarga la página y vuelve a intentarlo.',
  serviceUnreachable: 'Kamui no pudo conectarse a su servicio. Revisa tu conexión y vuelve a intentarlo.',
  couldNotFinish: 'Kamui no pudo terminar esto.',
  problemExpired:
    'El permiso de sesión que pidió el sitio ya venció. El sitio debe volver a pedirlo con una fecha de fin posterior.',
  problemNoCalls: 'El sitio pidió un permiso de sesión sin ninguna transacción.',
  problemNegativeFee: 'El sitio pidió un tope de comisión menor que cero.',
  problemEmptyKey: 'El sitio envió una clave de sesión vacía.',
  problemEmptyScope: 'El sitio no dijo qué contratos puede llamar el permiso de sesión.',
  problemTooManyEntries: (count: string) => `El sitio pidió más de ${count} permisos en un solo permiso de sesión.`,
  problemForbiddenEntrypoint: (entrypoint: string) =>
    `El sitio pidió llamar a '${entrypoint}', algo que un permiso de sesión nunca puede hacer.`,
  problemSelfCall:
    'El sitio pidió un permiso de sesión que actúa sobre tu propia cuenta, algo que un permiso de sesión nunca puede hacer.',
  problemNoLimit: (entrypoint: string, token: string) =>
    `El sitio no fijó un límite de gasto para ${entrypoint} en el token ${token}. Kamui solo aprueba una llamada a un token con un límite.`,
  problemUncovered: (entrypoint: string, token: string, notFungible: boolean) =>
    `El sitio pidió llamar a '${entrypoint}' en ${token}${notFungible ? ', que no es un token al que Kamui pueda ponerle un límite' : ''}, sin preguntarte cada vez. Ningún límite de gasto te protege ahí. El sitio puede pedirte que lo apruebes una transacción a la vez.`,
  problemOutlives: (entrypoint: string, token: string) =>
    `El sitio pidió llamar a '${entrypoint}' en ${token} sin preguntarte cada vez. Permite que otros gasten tus tokens, y lo que no gasten en el momento sigue permitido cuando termina la sesión. En su lugar, el sitio puede pedirte que lo apruebes transacción por transacción.`,
  problemCouldNotCheckToken: (token: string) =>
    `Kamui no pudo comprobar que ${token} sea un token sobre el que funcione un límite de gasto. Recarga esta página para intentarlo de nuevo.`,
  problemUnknownPreset: (preset: string) =>
    `El sitio pidió una descripción revisada por Kamui ("${preset}") que este sitio no tiene. No se aprobó nada; avísale al sitio.`,
  problemPresetOrigin: (preset: string, origin: string) =>
    `La descripción revisada "${preset}" que pidió el sitio no se hizo para ${origin}. No se aprobó nada; avísale al sitio.`,
  problemRenewOtherSite: (origin: string) =>
    `Este permiso de sesión se aprobó primero para ${origin}, así que solo ese sitio puede renovarlo.`,

  // login.ts
  noBrowserProving:
    'Todavía no se pueden crear cuentas en este sitio. Si ya tienes una cuenta, inicia sesión con tu llave de acceso, o recupérala con un guardián. Para crear una, usa un sitio de Kamui que ofrezca inicio de sesión con Google o Apple.',
  browserCannotProve: (services: string) =>
    `Este navegador no puede crear una cuenta de Kamui ni agregarse a una con ${services}: eso funciona en un Chrome, Edge, Firefox o Safari reciente en una computadora, y en algunos teléfonos y tabletas con suficiente memoria. Si ya tienes una cuenta, usa una llave de acceso que le hayas agregado. Una llave de acceso guardada en el Llavero de iCloud o en el Administrador de contraseñas de Google también está en tu teléfono. Para crear una cuenta, abre esta página en una computadora.`,
  fileTooLarge: 'Esto no es un archivo de recuperación de Kamui: es demasiado grande.',
  fileNotRecoveryFile: (reason: string) => `Esto no es un archivo de recuperación de Kamui (${reason}).`,
  fileOtherNetwork: 'Este archivo de recuperación es de otra red y no se puede usar aquí.',
  fileOtherVersion: 'Este archivo de recuperación es de otra versión de la cuenta de Kamui y no se puede usar aquí.',
  fileOlderVersion: (services: string) =>
    `Este archivo de recuperación es de una versión anterior de la cuenta de Kamui, y el inicio de sesión con ${services} en ella no está disponible en esta red. Inicia sesión con una llave de acceso agregada a esa cuenta, o recupérala con un guardián.`,
  moveFromSignedOut:
    'La cuenta desde la que te mudas ya no tiene la sesión iniciada en este dispositivo. Recarga la página.',
  doesNotReplace: 'Esta cuenta no reemplaza a otra. Recarga la página.',
  fileOtherIssuer: (service: string, issuer: string) =>
    `Este archivo de recuperación es para iniciar sesión con ${service}, no con ${issuer}.`,
  anotherService: 'otro servicio',
  fileOtherApplication: 'Este archivo de recuperación se hizo para otra aplicación y no se puede usar aquí.',
  passkeyNoAccount: 'Esta llave de acceso no está vinculada a una cuenta de Kamui.',
  passkeyOtherSite: 'Esta llave de acceso se creó para otro sitio.',
  passkeyAccountNotDeployed: 'La cuenta que nombra esta llave de acceso no existe en esta red.',
  passkeyAccountOtherVersion:
    'La cuenta que nombra esta llave de acceso usa otra versión de Kamui y no se puede usar aquí.',
  passkeyNotOwnerSignIn: (services: string) =>
    `Esta llave de acceso no es propietaria de la cuenta que nombra. Es posible que la hayan quitado; mejor inicia sesión con ${services} para agregar una clave para este dispositivo.`,
  passkeyNotOwnerNoSignIn:
    'Esta llave de acceso no es propietaria de la cuenta que nombra. Es posible que la hayan quitado; usa otra llave de acceso agregada a tu cuenta, o recupérala con tus guardianes.',
  alreadySignedInOtherTab: 'Este dispositivo ya había iniciado sesión desde otra pestaña. No cambió nada.',
  signedInWithPasskey: 'Iniciaste sesión con tu llave de acceso. No terminó ningún permiso de sesión.',
  earlierSignInFinished:
    'Un inicio de sesión anterior en este dispositivo sí terminó: este dispositivo tiene la sesión iniciada. Todos los permisos de sesión de tu cuenta terminaron cuando se agregó.',
  signInInterrupted: (services: string) =>
    `Un inicio de sesión en este dispositivo se interrumpió antes de terminar. No se agregó nada a tu cuenta; continúa con ${services} para terminarlo.`,
  closedWhileProving:
    'Esta página se cerró mientras verificaba tu inicio de sesión, probablemente porque el dispositivo se quedó sin memoria. Cierra otras pestañas y aplicaciones e inicia sesión otra vez, o inicia sesión en una computadora.',
  closedWhileProvingNotAdded:
    'Esta página se cerró mientras verificaba tu inicio de sesión, probablemente porque el dispositivo se quedó sin memoria. Este dispositivo no se agregó a tu cuenta. Cierra otras pestañas y aplicaciones e inicia sesión otra vez, o inicia sesión en una computadora.',
  earlierMoveFinished:
    'Un inicio de sesión anterior en este dispositivo sí terminó: tu cuenta nueva existe y este dispositivo es uno de sus propietarios. Siguiente paso: mueve tus fondos a ella.',
  earlierPreviousFinished:
    'Un inicio de sesión anterior en este dispositivo sí terminó: este dispositivo también tiene la sesión iniciada en tu cuenta anterior, y sus fondos se pueden mover desde aquí.',
  signIn: 'Iniciar sesión',
  pendingConnect: (origin: string) => `${origin} quiere conectarse. Primero inicia sesión.`,
  pendingExecute: (origin: string) => `${origin} te pide aprobar una transacción. Primero inicia sesión.`,
  pendingSign: (origin: string) => `${origin} te pide firmar un mensaje. Primero inicia sesión.`,
  recoveryFileOptional: 'Archivo de recuperación (opcional)',
  recoveryFileFor: (account: string) =>
    `Archivo de recuperación de la cuenta ${account}. Tu cuenta se tomará de este archivo y no se consultará la búsqueda de cuentas de Kamui.`,
  continueToCreate: (services: string) =>
    `Continúa con ${services} para crear tu cuenta, o para agregar este dispositivo a la cuenta que ya tienes.`,
  continueWithGoogle: 'Continuar con Google',
  continueWithApple: 'Continuar con Apple',
  continueWithDiscord: 'Continuar con Discord',
  continueWithFacebook: 'Continuar con Facebook',
  continueWithTwitch: 'Continuar con Twitch',
  firstSignInNote:
    'El primer inicio de sesión en un dispositivo tarda unos minutos y termina todos los permisos de sesión de tus sitios, en todos tus dispositivos. Requiere un navegador reciente, con 8 GB de memoria recomendados.',
  firstSignInNotePhone:
    'El primer inicio de sesión en un dispositivo tarda unos minutos y termina todos los permisos de sesión de tus sitios, en todos tus dispositivos. Este dispositivo hace un trabajo que usa gran parte de su memoria durante uno a tres minutos: cierra antes otras pestañas y aplicaciones. Si le falta memoria, la página se cierra y tienes que iniciar sesión otra vez.',
  storageCanDisappear:
    'El almacenamiento del navegador puede borrarse. Si este navegador pierde la clave de este dispositivo (Safari tras un tiempo sin uso, una ventana privada, borrar los datos del sitio), vuelves a iniciar sesión; un archivo de recuperación no recupera la clave.',
  alreadyHaveAccount: '¿Ya tienes una cuenta?',
  passkeyFastPath:
    'Una llave de acceso que agregaste a tu cuenta en otro dispositivo inicia tu sesión aquí al instante. No hay que esperar minutos de verificación y no termina ningún permiso de sesión.',
  usePasskey: 'Usar una llave de acceso',
  measureHeading: 'Medir la prueba de inicio de sesión (prueba en Sepolia)',
  measureNote:
    'Solo para pruebas en esta red. Inicia sesión con una cuenta que ya exista en Sepolia: este navegador genera la prueba de inicio de sesión, muestra cuánto tardó y se detiene. No se envía nada a Starknet y este dispositivo no se agrega a la cuenta.',
  measureWithGoogle: 'Medir con Google',
  measureWithDiscord: 'Medir con Discord',
  moreWaysToSignIn: 'Más formas de iniciar sesión',
  recoverWithGuardian: 'Recuperar con un guardián',
  lostKeyAndPasskeys: '¿Perdiste la clave de este dispositivo y tus llaves de acceso?',
  guardiansCanHelp:
    'Si tu cuenta tiene guardianes (una billetera de Starknet o de Ethereum que nombraste), pueden darle una clave nueva a este dispositivo. Una recuperación tarda siete días, y un propietario que todavía tenga acceso puede detenerla.',
  guardianRecoveryInProgress: (account: string) =>
    `Hay una recuperación con guardianes de la cuenta ${account} en curso desde este dispositivo.`,
  continueGuardianRecovery: 'Continuar la recuperación con guardianes',
  haveRecoveryFile: '¿Tienes un archivo de recuperación?',
  chooseRecoveryFile: (services: string) =>
    `Elígelo aquí y luego continúa con ${services} como siempre. El archivo le dice a Kamui cuál es tu cuenta cuando su búsqueda de cuentas no está disponible; no es una clave y no inicia sesión por sí solo.`,
  stepFinding: 'Buscando tu cuenta',
  stepFindingNormal: 'normalmente unos segundos',
  stepCreating: 'Creando tu cuenta en Starknet',
  stepCreatingNormal: 'normalmente uno o dos minutos, nunca más de 20',
  stepVerifying: 'Verificando tu inicio de sesión en este navegador',
  stepVerifyingNormal: 'normalmente unos minutos en una computadora de escritorio, nunca más de 20',
  stepVerifyingNormalPhone: 'normalmente de uno a tres minutos en un teléfono o una tableta, nunca más de 20',
  stepAdding: 'Agregando este dispositivo a tu cuenta',
  stepAddingNormal: 'normalmente uno o dos minutos, nunca más de 20',
  statusLookingUp: 'Buscando tu cuenta…',
  statusChecking: 'Revisando tu cuenta en Starknet…',
  statusDeploying: 'Creando tu cuenta en Starknet…',
  statusSubmitting: 'Enviando tu prueba…',
  signingIn: 'Iniciando sesión',
  signInStepsLabel: 'Pasos del inicio de sesión',
  stepRunning: (step: string, elapsed: string, normal: string) => `${step}: ${elapsed} hasta ahora; ${normal}.`,
  stepSkipped: (step: string) => `${step}: no hace falta, tu cuenta ya existe.`,
  stepDone: (step: string) => `${step}: listo.`,
  signingInStep: (step: string, of: string) => `Iniciando sesión (paso ${step} de ${of})`,
  signingInTitle: (step: string, of: string) => `Kamui: iniciando sesión, paso ${step} de ${of}`,
  keepPageOpen: 'Mantén esta página abierta. Iniciar sesión en un dispositivo nuevo tarda unos minutos la primera vez.',
  keepPageOpenPhone:
    'Mantén esta página abierta y la pantalla encendida, y no cambies a otra aplicación. Verificar tu inicio de sesión tarda de uno a tres minutos en un teléfono o una tableta.',
  runningElsewhere:
    'Hay un inicio de sesión en curso en otra pestaña de este navegador. Deja que termine ahí y luego recarga esta página.',
  tryAgain: 'Intentar de nuevo',
  newAccountQuestion: (service: string | undefined, previous: string, next: string) =>
    `La última vez que iniciaste sesión aquí ${service ? `con esta cuenta de ${service}` : 'con esta cuenta'}, se abrió tu cuenta de Kamui ${previous}. Esta vez el inicio de sesión lleva a ${next}, donde todavía no hay ninguna cuenta. Si continúas, se crea una cuenta nueva y vacía; no se mueve nada desde ${previous}.`,
  createNewAccount: 'Crear una cuenta nueva',
  nothingCreated: 'No se creó nada.',
  uncheckedNoAccount:
    'Kamui no pudo revisar en Starknet qué cuenta de Kamui abre este inicio de sesión. No se creó nada.',
  uncheckedStopped: 'No se creó nada. Vuelve a iniciar sesión en un momento.',
  uncheckedBack: (account: string) =>
    `Para volver a ${account}, inicia sesión con una llave de acceso de esa cuenta, o empieza de nuevo y elige su archivo de recuperación.`,
  uncheckedAccount: (account: string) =>
    `Kamui no pudo revisar en Starknet si este inicio de sesión abre tu cuenta ${account}, la que abrió aquí la última vez, o crea una nueva. No se creó nada.`,
  yesSignInHere: 'Sí, iniciar sesión aquí',
  signInOtherVersion: 'Este inicio de sesión es de otra versión de la cuenta de Kamui y no se puede usar aquí.',
  accountOlderVersion: (services: string) =>
    `Tu cuenta usa una versión anterior de Kamui, y el inicio de sesión con ${services} en ella todavía no está disponible en esta red. No cambió nada. Inicia sesión con una llave de acceso agregada a tu cuenta, o recupérala con un guardián.`,
  previousWrongAccount: (account: string) =>
    `Este inicio de sesión abrió ${account}, no la cuenta que esta reemplaza. Se le agregó la clave de este dispositivo; nada más cambió. Recarga la página.`,
  signedInPrevious:
    'También iniciaste sesión en tu cuenta anterior; este dispositivo es uno de sus propietarios. Ahora sus fondos se pueden mover desde esta página.',
  signInNotStartedHere: 'Este inicio de sesión no empezó aquí. Empieza de nuevo.',
  noSignInAnswer: 'No se encontró ninguna respuesta de inicio de sesión.',
  recoveryFileGone: 'El archivo de recuperación que elegiste ya no está aquí. Empieza de nuevo.',
  measureNeedsAccount:
    'Para medir se necesita una cuenta que ya exista en Sepolia. Primero inicia sesión en una computadora para crearla. No cambió nada.',
  measureAlreadyOwner:
    'Este dispositivo ya es propietario de la cuenta, así que no se generó ninguna prueba. No cambió nada.',
  proofMeasured: 'Prueba medida',
  proofMeasuredIn: (seconds: string) =>
    `Este navegador generó la prueba de inicio de sesión en ${seconds} segundos. No se envió nada a Starknet y este dispositivo no se agregó a tu cuenta.`,
  backToSignIn: 'Volver a iniciar sesión',
  cancelSignIn: 'Cancelar el inicio de sesión',
  doneMoveExisted:
    'Iniciaste sesión en tu cuenta nueva; este dispositivo se agregó a sus propietarios y todos sus permisos de sesión terminaron. Siguiente paso: mueve tus fondos a ella.',
  doneMoveNew:
    'Tu cuenta nueva está lista y este dispositivo es su propietario. Siguiente paso: mueve tus fondos a ella.',
  doneExisted: 'Sesión iniciada. Este dispositivo se agregó a tu cuenta; todos sus permisos de sesión terminaron.',
  doneNew: 'Tu cuenta está lista y este dispositivo tiene la sesión iniciada.',

  // home.ts
  returnWithoutKeyNoProving: (services: string) =>
    `volver a entrar requiere una llave de acceso agregada a la cuenta, o una recuperación con guardianes (el inicio de sesión con ${services} todavía no está disponible en esta red)`,
  returnWithoutKey:
    'volver a iniciar sesión significa verificar tu inicio de sesión otra vez, lo que tarda unos minutos',
  accountChangesUnpaid:
    'Por ahora Kamui no paga las comisiones de los cambios a tu cuenta en esta red, así que se rechaza agregar una llave de acceso, una billetera o un guardián, quitar un propietario y revocar un permiso de sesión. Tu cuenta y sus permisos de sesión siguen funcionando.',
  registryFull:
    'La lista de tus sesiones en Kamui está llena. Un permiso de sesión aprobado en este dispositivo se muestra aquí, pero no en tus otros dispositivos. Revoca los que ya no uses.',
  sessionsHeading: (count: string) => `Sesiones (${count})`,
  sessionsNote:
    'Un permiso de sesión deja que un sitio actúe por tu cuenta dentro de ciertos límites, sin preguntarte cada vez. Los límites que ves aquí se leen de tu cuenta. Los nombres de los sitios son los que Kamui registró cuando aprobaste cada uno.',
  registryUnavailable:
    'Kamui no pudo cargar su lista de tus sesiones, así que es posible que falten algunas aquí. Siguen funcionando hasta que vencen o se revocan. "Revocar todas las sesiones" termina todas, estén en la lista o no.',
  noSessions: 'Ningún sitio tiene un permiso de sesión en tu cuenta.',
  calledItself: (name: string) => `Se presentó como "${name}".`,
  reviewedByKamui: (name: string) => `Revisado por Kamui: ${name}.`,
  scopeUnknownEntries: (permissions: string, known: string) =>
    `Tu cuenta guarda ${permissions} para esta sesión, y Kamui conoce ${known}. Puede que pueda llamar a más de lo que se muestra. Revócala si no la reconoces.`,
  unlimitedToken: 'Esta sesión puede gastar cualquier cantidad de este token: ',
  revoke: 'Revocar',
  revokeQuestion: (origin: string) => `¿Revocar la sesión de ${origin}? El sitio tendrá que volver a pedirte permiso.`,
  yesRevoke: 'Sí, revocar',
  revokingSession: 'Revocando la sesión…',
  revokeAll: 'Revocar todas las sesiones',
  revokeAllQuestion: '¿Revocar todas las sesiones de tu cuenta? Cada sitio tendrá que volver a pedirte permiso.',
  yesRevokeAll: 'Sí, revocar todas',
  revokingAll: 'Revocando todas las sesiones…',
  walletsHeading: 'Billeteras',
  noWalletExtension:
    'No se encontró ninguna extensión de billetera en este navegador. Una billetera de Starknet (Ready, Braavos) o de Ethereum (MetaMask, Rabby) instalada aquí se puede agregar como propietaria de tu cuenta.',
  walletIsOwner:
    'Una billetera que agregas es propietaria: puede aprobar sesiones, firmar por tu cuenta y quitar a otros propietarios. Agregar una termina todos los permisos de sesión de tu cuenta.',
  ownersFullWallet: (count: string) =>
    `Tu cuenta tiene ${count} propietarios, el máximo que admite. Quita uno antes de agregar una billetera.`,
  addStarknetWallet: (wallet: string) => `Agregar ${wallet} (billetera de Starknet)`,
  addWalletQuestion: (wallet: string) =>
    `¿Agregar ${wallet} como propietaria de tu cuenta? Te pedirá firmar una vez. Todos los permisos de sesión de tu cuenta terminarán.`,
  yesAddIt: 'Sí, agregar',
  walletAccepts: (wallet: string) => `${wallet} está aceptando ser propietaria…`,
  addingWallet: 'Agregando la billetera a tu cuenta…',
  walletAdded: (wallet: string) => `${wallet} se agregó como propietaria de tu cuenta.`,
  ethereumLookupFailed:
    'No se pudo revisar si se admiten billeteras de Ethereum. Recarga esta página para volver a intentarlo.',
  ethereumUnavailable:
    'Esta cuenta no tiene verificador EIP-191. Para agregar una billetera de Ethereum como propietaria o guardián en el keychain, múdate a una cuenta nueva de Kamui que admita EIP-191.',
  addEthereumWallet: 'Agregar una billetera de Ethereum',
  addEthereumQuestion:
    '¿Agregar tu billetera de Ethereum como propietaria de tu cuenta? Te pedirá firmar un mensaje una vez. Todos los permisos de sesión de tu cuenta terminarán.',
  ethereumAccepts: 'La billetera de Ethereum está aceptando ser propietaria…',
  ethereumAdded: 'La billetera de Ethereum se agregó como propietaria de tu cuenta.',
  guardiansHeading: 'Guardianes',
  proposingGuardian: 'Proponiendo al guardián…',
  guardianProposed: 'Guardián propuesto. Vuelve en 48 horas para terminar de agregarlo.',
  guardiansExplained: (days: string) =>
    `Los guardianes pueden recuperar esta cuenta juntos si pierdes a todos los propietarios: cuando suficientes aprueban, se agrega un propietario nuevo después de ${days} días, a menos que lo canceles. Un guardián nunca firma por tu cuenta. Agregar uno tarda 48 horas.`,
  cancelRecovery: 'Cancelar esta recuperación',
  yesCancelIt: 'Sí, cancelarla',
  cancellingRecovery: 'Cancelando la recuperación…',
  recoveryCancelled: 'Recuperación cancelada.',
  noGuardians: 'Tu cuenta no tiene guardianes.',
  columnKey: 'Clave',
  columnWeight: 'Peso',
  remove: 'Quitar',
  removeGuardianQuestion: (kind: string) => `¿Quitar a este guardián (${kind})?`,
  removalAlreadyProposed: (kind: string) => `Ya se propuso quitar a este guardián (${kind}).`,
  removalLowersCounted: (lower: string, left: string) =>
    `Sin este guardián, los demás no podrían reunir las aprobaciones necesarias, así que esto también propone pedir la aprobación de ${lower} de los que quedan (${left}), un cambio que tarda 48 horas. Vuelve entonces y termina los dos cambios juntos: si solo se completa el primero, este guardián podría iniciar una recuperación con menos aprobaciones.`,
  removalLowersWeighted: (lower: string) =>
    `Sin este guardián, los demás no podrían reunir las aprobaciones necesarias, así que esto también propone pedir un peso total de ${lower}, un cambio que tarda 48 horas. Vuelve entonces y termina los dos cambios juntos: si solo se completa el primero, este guardián podría iniciar una recuperación con menos aprobaciones.`,
  removalTakes24: 'Quitarlo tarda 24 horas.',
  removalLastGuardian:
    'Es el último que tienes, así que quitarlo tarda 48 horas. Después, ningún guardián podrá recuperar tu cuenta.',
  yesRemoveIt: 'Sí, quitar',
  proposingRemoval: 'Proponiendo que se quite…',
  removalProposed: 'Se propuso quitarlo. Vuelve en 24 horas para terminar.',
  removalProposed48: 'Se propuso quitarlo. Vuelve en 48 horas para terminar.',
  thresholdCounted: (threshold: string, guardians: string) =>
    `Una recuperación necesita la aprobación de ${threshold} de ${guardians}.`,
  thresholdWeighted: (threshold: string, total: string) =>
    `Tus guardianes no cuentan todos igual: una recuperación necesita aprobaciones cuyos pesos sumen ${threshold}, de ${total} entre todos. Esta página solo cambia el umbral cuando cada guardián tiene peso 1.`,
  requireThreshold: (threshold: string, of: string) => `Pedir ${threshold} de ${of}`,
  requireThresholdQuestion: (threshold: string, of: string) =>
    `¿Pedir que ${threshold} de ${of} guardianes aprueben una recuperación? El cambio tarda 48 horas y cancela cualquier recuperación en curso.`,
  yesChangeIt: 'Sí, cambiarlo',
  proposingThreshold: 'Proponiendo el umbral…',
  changeProposed: 'Cambio propuesto. Vuelve en 48 horas para terminarlo.',
  pendingAdd: (label: string) => `Agregar a ${label} como guardián`,
  pendingRemove: (label: string) => `Quitar a ${label}`,
  pendingThreshold: (label: string) => `Pedir ${label}`,
  finishChange: (what: string) => `Terminar: ${what}`,
  finishAdd: (label: string) => `agregar a ${label} como guardián`,
  finishRemove: (label: string) => `quitar a ${label}`,
  finishThreshold: (label: string) => `pedir ${label}`,
  completingChange: 'Completando el cambio…',
  changeCompleted: 'Cambio completado.',
  pendingProposed: (what: string, when: string) => `${what}: está propuesto; se puede completar ${when}.`,
  finishRemoveAndLower: (label: string, threshold: string) =>
    `Terminar: quitar a ${label} y pedir ${threshold} para recuperar`,
  completingBoth: 'Completando los dos cambios…',
  bothCompleted: 'Los dos cambios se completaron.',
  removalWaitsCounted: (label: string, count: number, n: string) =>
    `Quitar a ${label}: está propuesto. Se puede completar cuando una recuperación no necesite más de ${n} ${count === 1 ? 'guardián' : 'guardianes'}: cambia eso primero.`,
  removalWaitsWeighted: (label: string, weight: string) =>
    `Quitar a ${label}: está propuesto. Se puede completar cuando una recuperación no necesite un peso total mayor de ${weight}: cambia eso primero.`,
  walletLabel: (wallet: string) => `${wallet} (billetera de Starknet)`,
  addGuardianButton: (label: string) => `Agregar a ${label} como guardián`,
  addGuardianQuestion: (label: string) =>
    `¿Agregar a ${label} como guardián? Firma un mensaje ahora para mostrar que puede aprobar una recuperación, y después de 48 horas podrá recuperar tu cuenta junto con los demás guardianes. No firma por tu cuenta.`,
  walletSharesAccount: (wallet: string) => `${wallet} está compartiendo su cuenta…`,
  addEthereumGuardian: 'Agregar una billetera de Ethereum como guardián',
  addEthereumGuardianQuestion:
    '¿Agregar tu billetera de Ethereum como guardián? Firma un mensaje ahora para que se conozca su clave, y después de 48 horas podrá recuperar tu cuenta junto con los demás guardianes.',
  ethereumRevealsKey: 'La billetera de Ethereum está mostrando su clave…',
  noEthereumWallet: 'No se encontró ninguna billetera de Ethereum.',
  thisPasskey: 'esta llave de acceso',
  thisDevice: 'este dispositivo',
  protectHeading: 'Protege esta cuenta',
  doneMark: 'Listo: ',
  checkPasskeyDone:
    'Una llave de acceso es propietaria de esta cuenta. Inicia tu sesión en otro dispositivo, y si pierdes la clave del navegador no te quedas fuera.',
  checkPasskeyTodo:
    'Agrega una llave de acceso, para no quedarte fuera si el navegador se borra o se pierde. Una llave de acceso que sincroniza tu administrador de contraseñas, como el Llavero de iCloud o el Administrador de contraseñas de Google, también inicia tu sesión en tu teléfono.',
  addPasskey: 'Agregar una llave de acceso',
  checkGuardiansDone: (guardians: string) =>
    `Guardianes que pueden recuperar esta cuenta si pierdes a todos los propietarios: ${guardians}.`,
  checkGuardiansTodo:
    'Nombra un guardián: una billetera, o alguien de confianza, que pueda devolverte el acceso si pierdes a todos los propietarios.',
  addGuardian: 'Agregar un guardián',
  checkFileDone: (time: string) => `Archivo de recuperación marcado como guardado el ${time}.`,
  checkFileTodo: 'Descarga el archivo de recuperación y guárdalo fuera del navegador.',
  downloadRecoveryFile: 'Descargar el archivo de recuperación',
  allDone: 'Todo listo.',
  someDone: (done: string, of: string) => `${done} de ${of} listos.`,
  recoveryFileHeading: 'Archivo de recuperación',
  noRecoveryFile: (services: string) =>
    `Iniciaste sesión con una llave de acceso, así que este dispositivo no guarda ningún archivo de recuperación. El archivo se crea al iniciar sesión con ${services}; descárgalo desde un dispositivo que haya iniciado sesión de esa forma.`,
  keepFileOutside:
    'Guarda este archivo fuera del navegador. El almacenamiento del navegador se puede borrar, incluso por Safari tras un tiempo sin uso. Perder la clave de este dispositivo obliga a iniciar sesión otra vez, lo que termina todos los permisos de sesión; una clave perdida puede seguir en la lista de dispositivos hasta que la quites.',
  keepACopy:
    'Guarda una copia. Junto con tu inicio de sesión, te permite llegar a tu cuenta aunque se pierda la búsqueda de cuentas de Kamui: elige el archivo en la página de inicio de sesión. Quien tenga el archivo puede ver cuál es tu cuenta, pero no puede usarla.',
  savedACopy: 'Guardé una copia fuera del navegador',
  fileMarkedSaved: 'Archivo de recuperación marcado como guardado.',
  fileChangedElsewhere:
    'La cuenta cambió en otra pestaña. Recarga esta página antes de marcar el archivo de recuperación como guardado.',
  previousAccountWarning: (account: string) =>
    `Este dispositivo también tiene la sesión iniciada en la cuenta que esta reemplaza, ${account}; al cerrar sesión también se olvida esa clave aquí, y puedes volver a iniciar sesión en ella desde esta página.`,
  readingAccount: 'Leyendo tu cuenta…',
  waitingForStarknet: 'Esperando a Starknet…',
  thisDevicesKey: 'la clave de este dispositivo',
  thisKind: (kind: string) => `este propietario (${kind})`,
  removeOwnerQuestion: (what: string) =>
    `¿Quitar ${what} de tu cuenta? Todos los permisos de sesión de tu cuenta terminarán.`,
  removingOwner: 'Quitando al propietario…',
  recoveredNote: (time: string, count: number, n: string) =>
    `Este dispositivo entró a tu cuenta con una recuperación con guardianes (${time}). ${count === 1 ? 'El propietario anterior sigue' : `Los ${n} propietarios anteriores siguen`} en la lista y ${count === 1 ? 'puede' : 'pueden'} seguir firmando por tu cuenta: quita los que ya no tengas.`,
  dismissStillHold: 'Descartar, todavía los tengo',
  yourAccount: 'Tu cuenta',
  rowAddress: 'Dirección',
  ownersHeading: (count: string, max: string) => `Propietarios (${count} de ${max})`,
  ownersNote:
    'Cada dispositivo donde inicias sesión tiene su propia clave. Una llave de acceso o una billetera que agregas también es propietaria. Quitar cualquier propietario termina todos los permisos de sesión de tu cuenta.',
  protectWithPasskey: 'Protege esta cuenta con una llave de acceso',
  deviceKeyInBrowser: (returning: string) =>
    `Este dispositivo firma con una clave guardada en este navegador. Si borras los datos del sitio, se pierde, y ${returning}. Una llave de acceso vive en este dispositivo, en una llave de seguridad, en tu teléfono o en tu administrador de contraseñas, a menudo se sincroniza con tus otros dispositivos e inicia tu sesión ahí sin esperar. Reemplazar la clave termina todos los permisos de sesión de tu cuenta.`,
  replaceWithPasskey: 'Reemplazar la clave de este dispositivo por una llave de acceso',
  replaceQuestion:
    '¿Reemplazar la clave de este dispositivo por una llave de acceso? La clave de este navegador deja de ser propietaria, y todos los permisos de sesión de tu cuenta terminarán.',
  yesUsePasskey: 'Sí, usar una llave de acceso',
  addPasskeyKeepKey: 'Agregar una llave de acceso y conservar la clave de este dispositivo',
  addPasskeyQuestion: '¿Agregar una llave de acceso a tu cuenta? Todos los permisos de sesión de tu cuenta terminarán.',
  yesAddPasskey: 'Sí, agregar una llave de acceso',
  passkeyLivesOn:
    'Una llave de acceso vive en este dispositivo, en una llave de seguridad, en tu teléfono o en tu administrador de contraseñas, e inicia tu sesión en otro dispositivo al instante. Agregar una termina todos los permisos de sesión de tu cuenta.',
  keyOnlyOthers: (services: string) =>
    `El inicio de sesión con ${services} todavía no está disponible en esta red: para volver a iniciar sesión aquí, usa una llave de acceso agregada a esta cuenta, o pide a tus guardianes una recuperación. Otro dispositivo que siga con la sesión iniciada sigue funcionando.`,
  keyOnlyAlone: (services: string) =>
    `Esta clave es la única propietaria de tu cuenta, y el inicio de sesión con ${services} todavía no está disponible en esta red: sin ella, solo una recuperación con guardianes te devuelve el acceso. Agrega primero una llave de acceso.`,
  fileDeletedToo:
    'El archivo de recuperación guardado en este dispositivo también se borra; descárgalo antes si no tienes una copia.',
  signOut: 'Cerrar sesión',
  signOutPasskeyNote:
    'Al cerrar sesión, tu cuenta se olvida en este dispositivo. La llave de acceso sigue donde se creó y sigue siendo propietaria de tu cuenta.',
  signOutKeyNote:
    'Al cerrar sesión, la clave de este dispositivo se olvida aquí. La clave sigue siendo propietaria de tu cuenta en Starknet hasta que la quites desde un dispositivo que siga con la sesión iniciada.',
  signOutPasskeyQuestion:
    '¿Cerrar sesión en este dispositivo? Kamui olvida tu cuenta aquí; la llave de acceso sigue donde se creó y sigue siendo propietaria de tu cuenta, y se puede quitar de la lista de propietarios desde un dispositivo que siga con la sesión iniciada.',
  signOutKeyQuestion:
    '¿Cerrar sesión en este dispositivo? Kamui olvida aquí la clave de este dispositivo; la clave sigue siendo propietaria de tu cuenta hasta que la quites desde otro dispositivo.',
  yesSignOut: 'Sí, cerrar sesión',

  // home-controller.ts
  sessionRevoked: (origin: string) => `Sesión de ${origin} revocada.`,
  revocationNotShown: 'La revocación se envió, pero la cuenta todavía muestra la sesión.',
  walletNotShown:
    'La billetera se envió, pero la cuenta no la muestra. Si otro dispositivo cambió tu cuenta mientras tanto, vuelve a intentarlo.',
  allSessionsRevoked: 'Se revocaron todas las sesiones de tu cuenta.',
  ownerRemoved: 'Propietario quitado. Todos los permisos de sesión de tu cuenta terminaron.',
  walletIsGuardian:
    'Esta billetera es guardián de tu cuenta. Un guardián no puede ser también propietario: elige otra billetera.',
  candidateAlreadyGuardian: (label: string) => `Ya es guardián: ${label}.`,
  candidateIsOwner: (label: string) =>
    `Ya es propietario de tu cuenta: ${label}. Un propietario no puede ser también guardián: elige otra billetera.`,

  // approval-controller.ts
  sessionNotShown: 'El permiso de sesión se envió, pero la cuenta no lo muestra.',
  signatureNotAccepted:
    'Tu cuenta no acepta la firma de este dispositivo. Inicia sesión otra vez y vuelve a intentarlo.',

  // owner.ts
  passkeyRemovedSignIn: 'Esta llave de acceso ya no es propietaria de tu cuenta. Inicia sesión otra vez.',

  // vault.ts
  storageHint:
    'Este navegador no prometió conservar los datos de Kamui para este sitio. Una ventana privada los borra al cerrarse, y borrar los datos del sitio también; en ambos casos este dispositivo pierde la sesión hasta que vuelvas a iniciarla.',

  // proving.ts
  statusVerifying: 'Verificando tu inicio de sesión en este navegador. Mantén esta página abierta…',
  statusPreparingSignIn: 'Preparando tu inicio de sesión en este navegador…',
  statusPreparingProof: 'Preparando la prueba en el navegador…',
  statusLoadingVerifier: 'Cargando el verificador (unos 100 MB la primera vez)…',

  // token-calls.ts
  uncoveredUnreadable: (entrypoint: string) =>
    `Kamui no pudo comprobar si un límite de gasto te protege cuando este sitio llama a '${entrypoint}'. Recarga esta página para comprobarlo de nuevo.`,
  uncoveredCanMove: (entrypoint: string) =>
    `Este sitio puede mover o entregar tus tokens o NFT con '${entrypoint}' sin volver a preguntarte, y ningún límite de gasto se le aplica.`,
  uncoveredOutlives: (entrypoint: string) =>
    `Este sitio puede permitir que otros gasten tus tokens con '${entrypoint}' sin volver a preguntarte. Lo que no gasten en el momento sigue permitido cuando termina la sesión.`,

  // wallets.ts
  walletAlreadyOwner: 'Esta billetera ya es propietaria de tu cuenta.',
  walletGaveNoAccount: (wallet: string) => `${wallet} no compartió ninguna cuenta.`,
  walletOtherNetwork: (wallet: string) =>
    `${wallet} está en otra red. Cámbiala a la red de esta cuenta y vuelve a intentarlo.`,
  walletNoSingleKeyOwner: (wallet: string) =>
    `La cuenta de ${wallet} no muestra una única clave de firma, así que no puede ser propietaria. No se admiten billeteras con guardián ni con varios firmantes.`,
  ethereumGaveNoAccount: 'La billetera de Ethereum no compartió ninguna cuenta.',

  // passkey-registration.ts
  passkeyAlreadyOwner: 'Esta llave de acceso ya es propietaria de tu cuenta.',
  passkeyNotDiscoverable:
    'Tu autenticador creó una llave de acceso que no puede iniciar tu sesión en otro dispositivo. No se agregó nada. Prueba otro autenticador, o un administrador de contraseñas que sincronice llaves de acceso.',
  passkeyAccepts: 'La llave de acceso está aceptando ser propietaria…',
  addingPasskeyRetiring: 'Agregando la llave de acceso y retirando la clave de este dispositivo…',
  addingPasskey: 'Agregando la llave de acceso a tu cuenta…',
  passkeyReplacedKey:
    'Listo: este dispositivo ahora firma con la llave de acceso, y su clave anterior se quitó de tu cuenta.',
  passkeyAdded: 'Llave de acceso agregada a tu cuenta.',
  passkeyNotShown:
    'La llave de acceso se envió, pero la cuenta no la muestra. Si otro dispositivo cambió tu cuenta mientras tanto, vuelve a intentarlo.',

  // eviction.ts
  evictKeyOfAnotherDevice: 'la clave de otro dispositivo',
  evictPasskey: 'la llave de acceso',
  evictStarknetWallet: 'la billetera de Starknet',
  evictEthereumWallet: 'la billetera de Ethereum',
  evictTheOwner: 'el propietario',
  evictedOwner: (what: string, key: string) => `${what} ${key}`,
  evictionQuestion: (count: string, owner: string) =>
    `Tu cuenta ya tiene ${count} propietarios, el máximo que admite. Iniciar sesión aquí quita el más antiguo, ${owner}, y termina todos los permisos de sesión de tu cuenta. ¿Continuar?`,
  evictionRefused:
    'No cambió nada: este dispositivo no se agregó y no se quitó ningún propietario. Para hacer espacio, abre Kamui en un dispositivo con la sesión iniciada, quita un propietario que ya no uses y luego vuelve a iniciar sesión aquí.',
  ownersUnreadable:
    'Kamui no pudo leer los propietarios de tu cuenta en Starknet, así que no puede saber si iniciar sesión aquí quitaría a uno. No cambió nada.',
  ownersUnchecked:
    'No cambió nada: este dispositivo no se agregó. Vuelve a iniciar sesión cuando se pueda conectar con Starknet.',

  // approval.ts
  callsItself: (name: string) => `Se presenta como "${name}". Confía en la dirección de arriba, no en el nombre.`,
  checkTheSite: 'Revisa que este sea el sitio del que vienes.',
  rowYourAccount: 'Tu cuenta',
  rowNetwork: 'Red',
  belowIsWhatWasAsked: 'Abajo está lo que pidió el sitio. No se aprobó nada de eso.',
  earlierHandedBack: (at: string, until: string) =>
    `Tu transacción anterior para este sitio (${at}) se firmó y se devolvió al sitio, que todavía puede enviarla hasta ${until}. Si esta solicitud pide lo mismo, espera hasta entonces y recarga esta página: aprobar ahora podría hacerlo dos veces.`,
  earlierMayLandSession: (at: string, until: string) =>
    `Tu aprobación anterior de un permiso de sesión para este sitio (${at}) se envió, pero la ventana se cerró antes de que Starknet la confirmara, y todavía puede completarse hasta ${until}. Si esta solicitud pide lo mismo, espera hasta entonces y recarga esta página: aprobar ahora podría hacerlo dos veces.`,
  earlierMayLandTransaction: (at: string, until: string) =>
    `Tu transacción anterior para este sitio (${at}) se envió, pero la ventana se cerró antes de que Starknet la confirmara, y todavía puede completarse hasta ${until}. Si esta solicitud pide lo mismo, espera hasta entonces y recarga esta página: aprobar ahora podría hacerlo dos veces.`,
  earlierLostTransaction: (at: string) =>
    `Tu transacción anterior para este sitio (${at}) se completó, pero es posible que el sitio nunca haya recibido la respuesta de Kamui: la ventana se cerró antes de poder enviarla. Lo que hizo se puede ver desde el sitio.`,
  earlierSessionActive: (until: string) =>
    `Ese permiso de sesión está en tu cuenta hasta ${until}; aparece en la página de tu cuenta, donde puedes revocarlo.`,
  earlierCreatesSecond: 'Aprobar esta solicitud crea un segundo permiso de sesión.',
  earlierLostApproval: (at: string) =>
    `Tu aprobación anterior para este sitio (${at}) se completó, pero es posible que el sitio nunca haya recibido la respuesta de Kamui: la ventana se cerró antes de poder enviarla.`,
  existingSessions: (sessions: string, until: string) =>
    `Este sitio ya tiene ${sessions} en tu cuenta, la más reciente ${until}. Aprobar crea otra; siguen funcionando hasta que vencen o las revocas desde la página de tu cuenta.`,
  untilMoment: (time: string, relative: string) => `hasta ${time} (${relative})`,
  existingSessionCovers: (until: string) =>
    `Este sitio ya tiene un permiso de sesión en tu cuenta ${until}, y ya permite todo lo que se pide aquí. Aprobar crea un segundo; el primero sigue funcionando hasta que vence o lo revocas desde la página de tu cuenta.`,
  existingSessionNotCovers: (until: string) =>
    `Este sitio ya tiene un permiso de sesión en tu cuenta ${until}, que no permite todo lo que se pide aquí. Aprobar crea un segundo; el primero sigue funcionando hasta que vence o lo revocas desde la página de tu cuenta.`,
  readingRequest: 'Leyendo la solicitud…',
  approvingSession: 'Aprobando el permiso de sesión…',
  sessionRenewal: 'Renovación de sesión',
  connectionRequest: 'Solicitud de conexión',
  renewalAsks:
    'Pide renovar un permiso de sesión que tu cuenta ya tiene: permiso para actuar por tu cuenta sin preguntarte cada vez. Aprobar reemplaza ese permiso con los límites de abajo; su conteo de transacciones y sus periodos de gasto empiezan de nuevo.',
  sessionAsks:
    'Pide un permiso de sesión: permiso para actuar por tu cuenta sin preguntarte cada vez, dentro de estos límites.',
  renewalUnchecked:
    'Kamui no pudo revisar para qué sitio se aprobó primero este permiso de sesión. Apruébalo solo si vienes del sitio de arriba.',
  whatItMayCall: 'Qué puede llamar',
  reviewedPreset: (name: string) =>
    `Revisado por Kamui: sus responsables revisaron qué puede llamar "${name}". Los nombres de abajo vienen de esa revisión; abre uno para ver su dirección.`,
  presetOtherNetwork: (preset: string) =>
    `La revisión de Kamui de "${preset}" no cubre esta red de Starknet. Lo que sigue es la solicitud propia del sitio.`,
  presetOverride: 'Este sitio pidió más de lo que Kamui revisó para él. Lo que sigue no está verificado.',
  limitsHeading: 'Límites',
  spendingLimitsHeading: 'Límites de gasto',
  sessionCanSign:
    'Mientras dure el permiso de sesión, este sitio también puede firmar mensajes como tu cuenta. Termina cuando vence, cuando agregas o quitas un dispositivo, o cuando lo revocas.',
  willNotApprove: 'Kamui no aprobará esta solicitud:',
  approve: 'Aprobar',
  deny: 'Rechazar',
  sendingTransaction: 'Enviando la transacción…',
  signingTransaction: 'Firmando la transacción…',
  transactionRequest: 'Solicitud de transacción',
  fullAuthority:
    'Te pide aprobar una transacción desde tu cuenta. Esto usa toda tu autoridad: no se le aplica ningún límite de sesión ni de gasto.',
  callOf: (call: string, of: string) => `Llamada ${call} de ${of}`,
  rowArguments: 'Argumentos',
  none: 'ninguno',
  sendsAmount: (amount: string, unidentified: boolean) =>
    `Envía ${amount}${unidentified ? ' de un token no identificado' : ''} fuera de tu cuenta.`,
  approvesAmount: (amount: string, unidentified: boolean) =>
    `Permite que otra dirección gaste hasta ${amount}${unidentified ? ' de un token no identificado' : ''} de tu cuenta.`,
  rowTo: 'Para',
  rowSpender: 'Quién gasta',
  rowAmount: 'Cantidad',
  amountSmallestUnit: (amount: string, raw: string) => `${amount} (${raw} en la unidad más pequeña)`,
  willNotApproveTransaction:
    'Kamui no aprobará esta solicitud. Las claves de dispositivo, los permisos de sesión y los límites solo se pueden cambiar aquí en Kamui, nunca desde un sitio.',
  handBackNote: (origin: string) =>
    `Si apruebas, Kamui firma esta transacción y se la devuelve a ${origin}, que la envía y paga la comisión de la red. Puede completarse una sola vez, exactamente como se muestra, en un plazo de 10 minutos.`,
  transactionSent: 'Transacción enviada',
  transactionNoReference: (origin: string) =>
    `Tu transacción se completó en Starknet, pero el servicio de Kamui nunca entregó su referencia, así que Kamui no puede pasársela a ${origin}. Vuelve al sitio: ahí se ve lo que hizo la transacción.`,
  signatureRequest: 'Solicitud de firma',
  signMessageWarning:
    'Te pide firmar un mensaje como tu cuenta. No se envía nada a Starknet ni se paga ninguna comisión, pero una firma puede comprometerte con lo que dice el mensaje. Firma solo lo que entiendas, para un sitio en el que confíes.',
  whoMessageIsFor: 'Para quién es el mensaje',
  siteWrittenValues: 'Estos valores los escribe el sitio. Kamui no puede verificarlos.',
  messageHeading: (type: string) => `Mensaje (${type})`,
  columnField: 'Campo',
  columnType: 'Tipo',
  columnValue: 'Valor',
  messageHash: 'Hash del mensaje',
  messageHashNote: 'Lo que firma tu cuenta, para la cuenta y la red indicadas arriba.',
  rowHash: 'Hash',
  fullTypedData: 'Datos tipados completos',
  willNotSign: 'Kamui no firmará este mensaje:',
  requestTargetsAccount: (entrypoint: string) => `'${entrypoint}' actúa sobre tu propia cuenta`,
  requestOutsideExecution: 'es una transacción escrita como mensaje (una ejecución externa)',
  requestNoNetwork: 'no indica ninguna red',
  requestOtherNetwork: 'es para una red distinta de la de tu cuenta',
  sign: 'Firmar',
  signing: 'Firmando…',

  // submissions.ts
  earlierUncheckable: 'No se puede revisar la aprobación anterior en un bloque aceptado. Vuelve a intentarlo.',
  approvalChangedTryAgain: 'Esta aprobación cambió en otra ventana. Vuelve a intentarlo.',
  requestIntentMismatch:
    'Esta solicitud coincide con el ID de una aprobación anterior, pero pide acciones distintas. Vuelve al sitio para hacer una solicitud nueva.',
  checkingEarlierAttempt: 'Revisando si el intento anterior se completó…',
  requestAlreadyDenied: 'Esta solicitud ya se rechazó. Vuelve al sitio para hacer una solicitud nueva.',
  requestChangedElsewhere: 'Esta solicitud cambió en otra ventana. Vuelve al sitio para hacer una solicitud nueva.',
  approvalBeingSigned: 'Esta aprobación se está firmando en otra ventana. Vuelve a intentarlo cuando termine.',
  approvalChangedReturn: 'Esta aprobación cambió en otra ventana. Vuelve al sitio para hacer una solicitud nueva.',
  approveAgain:
    'Cuando quieras, presiona Aprobar otra vez: Kamui primero revisa si se completó, y nunca la envía dos veces.',
  savedApprovalMissing: 'A la aprobación guardada le falta su transacción firmada.',
  serviceDidNotConfirmSession:
    'El servicio de Kamui no confirmó que el permiso de sesión se enviara, así que pudo haberse completado o no.',
  serviceDidNotConfirmTransaction:
    'El servicio de Kamui no confirmó que la transacción se enviara, así que pudo haberse completado o no.',
  waitingForNetwork: 'Esperando a la red…',
  receiptNotYet: 'El comprobante todavía no muestra una transacción aceptada y exitosa.',
  starknetNotConfirmedSession:
    'Starknet todavía no confirmó el permiso de sesión, así que pudo haberse completado o no.',
  starknetNotConfirmedTransaction: 'Starknet todavía no confirmó la transacción, así que pudo haberse completado o no.',

  // migration.ts
  moveHeading: 'Múdate a tu cuenta nueva de Kamui',
  movePartsStay:
    'Las llaves de acceso, los guardianes y los permisos de sesión se quedan en la cuenta donde se agregaron y no se mueven.',
  moveCreate:
    'Crea tu cuenta nueva: continúa con el mismo inicio de sesión que usaste para esta. La clave con la que firma este dispositivo pasa a ser la primera propietaria de la cuenta nueva, y no termina ningún permiso de sesión de esta cuenta.',
  moveCreateNoProving: (services: string) =>
    `Crear la cuenta nueva requiere iniciar sesión con ${services}, algo que todavía no está disponible en esta red.`,
  moveSignInTakes: 'Iniciar sesión tarda unos minutos la primera vez, como pasó con esta cuenta.',
  moveFunds:
    'Mueve tus fondos: STRK, ETH y los demás tokens de la lista de Kamui, de esta cuenta a la nueva, en una sola transacción que paga Kamui.',
  moveProtect: 'Protege la cuenta nueva: vuelve a agregarle una llave de acceso y guardianes.',
  moveIntro:
    'Las cuentas de Kamui ahora usan una versión más nueva. Esta cuenta sigue funcionando como está; mudarte te da una cuenta en la versión nueva y trae tus fondos, en tres pasos.',
  yesFinish: 'Sí, terminar',
  accountChangedElsewhere: 'La cuenta cambió en otra pestaña. Recarga esta página.',
  readingPreviousBalances: 'Leyendo los saldos de tu cuenta anterior…',
  previousNotHere: (account: string, funds: string) =>
    `Esta cuenta reemplaza a ${account}, que todavía tiene ${funds}, pero este dispositivo no tiene la sesión iniciada en esa cuenta, así que todavía no se pueden mover sus fondos desde aquí.`,
  previousNeedsSignIn: (services: string) =>
    `Moverlos requiere iniciar sesión con ${services} en la cuenta anterior, algo que todavía no está disponible en esta red. Un dispositivo que siga con la sesión iniciada en ella puede moverlos.`,
  signInToPrevious:
    'Inicia sesión en la cuenta anterior con el mismo inicio de sesión que usaste para ella. La clave con la que firma este dispositivo se agrega a esa cuenta, esta cuenta sigue con la sesión iniciada, y luego los fondos se pueden mover desde esta página.',
  columnInPrevious: 'En la cuenta anterior',
  couldNotBeRead: 'no se pudo leer',
  finishWithoutMoving: 'Terminar sin mover',
  finishWithoutMovingQuestion: (funds: string, account: string) =>
    `¿Terminar la mudanza sin mover ${funds}? Se quedan en ${account}, y esta página luego muestra solo la cuenta nueva.`,
  fundsStillThere: (funds: string) => `Mueve tus fondos: ${funds} siguen en la cuenta anterior.`,
  balancesUnreadable: 'Mueve tus fondos: todavía no se pudieron leer algunos saldos de la cuenta anterior.',
  fundsMoved: 'Tus fondos se movieron a esta cuenta.',
  nothingToMove: 'Nada que mover: la cuenta anterior no tiene ninguno de los tokens que mueve Kamui.',
  newAccountExists: 'Tu cuenta nueva existe y este dispositivo es uno de sus propietarios.',
  protectBelow: 'Protege la cuenta nueva: la lista de "Protege esta cuenta", más abajo.',
  replacesOlder: (account: string) => `Esta cuenta reemplaza a ${account}, que usa una versión anterior de Kamui.`,
  previousAccount: 'Cuenta anterior',
  thisAccount: 'Esta cuenta',
  tokenLeftWhereItIs: 'Un token que no se pudo leer se queda donde está. Recarga la página para volver a intentarlo.',
  moveOneTransaction:
    'Todo lo de la lista se mueve en una sola transacción de la cuenta anterior a esta. Kamui la paga, y solo acepta tu propia cuenta nueva como destino.',
  moveEverything: 'Mover todo a la cuenta nueva',
  moveQuestion: (funds: string, account: string) =>
    `¿Mover ${funds} de ${account} a esta cuenta? Kamui paga la transacción.`,
  yesMoveIt: 'Sí, moverlo',
  movingFunds: 'Moviendo tus fondos…',
  movedFunds: (funds: string) => `Fondos movidos a esta cuenta: ${funds}.`,
  previousStays:
    'La cuenta anterior se queda en Starknet con sus propietarios, guardianes y permisos de sesión, y el propietario con el que este dispositivo inició sesión ahí sigue siéndolo. Terminar solo hace que esta página muestre únicamente tu cuenta nueva.',
  finishMoving: 'Terminar la mudanza',
  finishMovingQuestion:
    '¿Terminar la mudanza? Esta página luego muestra solo la cuenta nueva; la anterior se queda en Starknet tal como está.',
  listSeparator: ', ',

  // recovery-notice.ts, recovery-controller.ts: a pending recovery, shown and cancelled
  overrideRecoveryHeading: 'Alguien está intentando recuperar esta cuenta',
  guardianRecoveryHeading: 'Tus guardianes están recuperando esta cuenta',
  overrideRecoveryStarted: (started: string, service: string) =>
    `El ${started} se usó un inicio de sesión con tu cuenta de ${service} en otra aplicación para agregar un dispositivo nuevo a esta cuenta.`,
  overrideRecoveryNotYou:
    'Si no fuiste tú, cancélala ahora. Si iniciaste una recuperación, comprueba que esta hora coincida.',
  guardianRecoveryStarted: (started: string) => `El ${started} aprobaron un propietario nuevo.`,
  guardianRecoveryNotAsked: 'Si no lo pediste, cancela esta recuperación ahora.',
  recoveryControlAnyMoment: 'Puede obtener el control en cualquier momento.',
  recoveryControlIn: (left: string) => `Tiempo que falta para que obtenga el control: ${left}.`,
  recoveryControlUntil: (until: string) => `Puede obtener el control en cualquier momento, hasta el ${until}.`,
  recoveryControlUnless: (left: string, at: string) => `Obtiene el control en ${left} (${at}), a menos que canceles.`,
  recoveryStartedAgain: (service: string) =>
    `Ya cancelaste una antes. Si tampoco iniciaste esta, deja de usar cualquier aplicación en la que hayas iniciado sesión hace poco con ${service}, y revisa si en tu cuenta de ${service} hay inicios de sesión que no reconoces.`,
  newDeviceNotAdded: 'El dispositivo nuevo no se agregó. Tus aplicaciones siguen conectadas.',
  guardiansMayStartAnother:
    'Es posible que puedan iniciar otra de inmediato. Quita a cualquier guardián en el que ya no confíes: tarda 24 horas.',
  recoveryMayStartAgain:
    'Vuelve a abrir esta página antes de siete días. Alguien puede iniciar otra recuperación, y una nueva también espera siete días.',
  recoveryNotStartedByYou: (service: string) =>
    `Si no la iniciaste, deja de usar cualquier aplicación en la que hayas iniciado sesión hace poco con ${service}, y revisa si en tu cuenta de ${service} hay inicios de sesión que no reconoces.`,
  isPreviousAccount: (account: string) => `Esta es tu cuenta anterior, ${account}.`,
  recoveryUnchecked: 'Kamui no pudo comprobar si alguien está recuperando esta cuenta.',
  previousRecoveryUnchecked: (account: string) =>
    `Kamui no pudo comprobar si alguien está recuperando tu cuenta anterior, ${account}.`,
  checkingAgain: 'Revisando…',
  seeDetails: 'Ver detalles',
  lookingItUp: 'Buscando…',
  rowNewKey: 'Clave nueva',
  rowNewOwner: 'Propietario nuevo',
  rowStarted: 'Inicio',
  rowGetsControl: 'Obtiene el control',
  transactionNotFound: 'Kamui no la encontró. Cierra y abre Detalles para volver a intentarlo.',
  newKeyNotFound: 'Kamui no la encontró.',
  ownersChangedHeading: 'Los propietarios de esta cuenta cambiaron',
  ownersChangedSinceCancel: (day: string) =>
    `Desde que cancelaste una recuperación el ${day}, se agregó o se quitó un propietario.`,
  ownersChangedSince: (day: string) => `Desde el ${day}, se agregó o se quitó un propietario.`,
  recoveryFinishedFirst: 'La recuperación terminó antes de que se pudiera cancelar, y se agregó un propietario.',
  checkOwnersBelow: 'Revisa la lista de abajo y quita a los que no reconozcas.',
  cancelUncertain:
    'Kamui no pudo confirmar la cancelación, así que pudo haberse completado o no. Espera un minuto y vuelve a pulsar "Cancelar esta recuperación": Kamui lo comprueba primero.',
  cancelUnread:
    'La cancelación se completó, pero Kamui no pudo volver a leer tu cuenta para comprobarlo. Recarga esta página en un minuto.',

  // upgrades.ts: upgrading the account in place
  upgradeAvailable: 'Hay una versión nueva de Kamui',
  upgradeSameAccount: 'Tu dirección, tus tokens y tus NFT siguen siendo los mismos. No hay nada que mover.',
  upgradeTakes:
    'La actualización tarda 48 horas. Hasta que termine, tu cuenta funciona como antes, y cualquier dispositivo con la sesión iniciada en ella puede cancelarla. Iniciar sesión en un dispositivo nuevo, o agregar o quitar un propietario, también la cancela.',
  upgradeExpired: 'Tu última actualización no se terminó a tiempo y caducó. Puedes volver a iniciarla.',
  upgradeOwnersChanged:
    'Tu última actualización se canceló porque cambiaron los propietarios de tu cuenta. Puedes volver a iniciarla.',
  upgradeUnchecked:
    'Kamui no pudo comprobar si hay una actualización de tu cuenta en espera. Recarga la página para volver a intentarlo.',
  startUpgrade: 'Iniciar la actualización',
  startUpgradeQuestion:
    '¿Iniciar la actualización a la versión nueva? Podrás terminarla en 48 horas, y cualquiera de tus dispositivos puede cancelarla hasta entonces.',
  yesStartIt: 'Sí, iniciarla',
  startingUpgrade: 'Iniciando la actualización…',
  upgradeStarted: 'Actualización iniciada. Vuelve en 48 horas para terminarla.',
  upgradeWithdrawn: 'Kamui retiró esta versión, así que no se puede terminar ahora.',
  upgradeFinishNow: (until: string) => `Se puede terminar ahora, hasta el ${until}.`,
  upgradeFinishLater: (when: string) => `Se puede terminar ${when}.`,
  upgradeReadyHeading: 'Tu actualización está lista',
  upgradeWaitingHeading: 'Tu actualización está en espera',
  upgradeStartedHere: 'Iniciaste una actualización a la versión nueva de Kamui desde este dispositivo.',
  upgradeWaitingNote:
    'Tu cuenta funciona como antes hasta que la actualización termine. Cualquier dispositivo con la sesión iniciada en ella puede cancelarla. Iniciar sesión en un dispositivo nuevo, o agregar o quitar un propietario, también la cancela.',
  upgradeStartedElsewhere:
    'Hay una actualización de tu cuenta en espera y, hasta donde Kamui puede saber, no se inició desde este dispositivo.',
  upgradeVersionUnknown: 'Es a una versión que este sitio no conoce.',
  upgradeNotYou:
    'Si no la iniciaste en otro dispositivo, cancélala ahora y luego quita a todos los propietarios que no reconozcas.',
  cancelUpgrade: 'Cancelar la actualización',
  cancelUpgradeQuestion: '¿Cancelar la actualización? Tu cuenta se queda en la versión que usa ahora.',
  cancellingUpgrade: 'Cancelando la actualización…',
  upgradeCancelled: 'Actualización cancelada. Tu cuenta se queda en la versión que usa ahora.',
  finishUpgrade: 'Terminar la actualización',
  finishingUpgrade: 'Terminando la actualización…',
  upgradeFinished: 'Actualización terminada. Tu cuenta usa la versión nueva de Kamui.',

  // guardians.ts
  guardianNumbered: (kind: string, n: string) => `${kind} (guardián ${n})`,
  thresholdLabelCounted: (n: string, of: string) => `${n} de ${of} para recuperar`,
  thresholdLabelWeighted: (n: string, total: string) => `un peso total de ${n} de ${total} para recuperar`,
  walletOnOtherNetwork: (wallet: string) => `${wallet} está en otra red.`,
  walletNoSingleKeyGuardian: (wallet: string) =>
    `La cuenta de ${wallet} no muestra una única clave de firma, así que no puede ser guardián.`,
  walletCannotGuard: (wallet: string) =>
    `${wallet} no firmó con la única clave de firma de su cuenta, así que no podría aprobar una recuperación y no puede ser guardián. No se admiten billeteras con guardián (como Argent Shield), con firmante de hardware o con varios firmantes.`,

  // recover-guardian.ts
  accountAddress: 'Dirección de la cuenta',
  recoverIntro:
    'Si perdiste a todos los propietarios de tu cuenta, sus guardianes pueden darte uno nuevo. Escribe la dirección de tu cuenta. Si invitaste a un guardián con un enlace, está en ese mensaje.',
  findGuardians: 'Buscar a los guardianes',
  notAnAddress: 'Esa no es una dirección de Starknet.',
  readingTheAccount: 'Leyendo la cuenta…',
  noAccountAtAddress: 'No hay ninguna cuenta en esa dirección en esta red.',
  accountOtherVersion: 'Esa cuenta usa otra versión de Kamui y no se puede recuperar aquí.',
  lookingForGuardians: 'Buscando a los guardianes en este navegador…',
  guardiansMustApprove: (guardians: string, threshold: string) =>
    `${guardians}; se necesita la aprobación de ${threshold}.`,
  guardianHere: (n: string, kind: string, label: string) => `Guardián ${n}: ${kind} (${label}, en este navegador)`,
  guardianNotHere: (n: string, kind: string) => `Guardián ${n}: ${kind} (no está en este navegador)`,
  approveAndStart: 'Aprobar e iniciar la recuperación',
  back: 'Volver',
  earlierRecoveryExpired:
    'Una recuperación anterior de esta cuenta nunca se completó y ya no puede completarse. Hay que borrarla antes de poder iniciar una nueva.',
  clearIt: 'Borrarla',
  recoveryInFlight: (when: string) =>
    `Ya hay una recuperación de esta cuenta en curso; se puede completar ${when}. Solo el dispositivo que la inició tiene la clave nueva.`,
  onlyPasskeyHere: 'En este sitio, solo una llave de acceso ya agregada a la cuenta puede iniciar sesión.',
  signInInstead: (services: string) => `Mejor inicia sesión con ${services} si la cuenta se creó de esa forma.`,
  noGuardiansToRecover: 'Esta cuenta no tiene guardianes, así que no se puede recuperar de esta forma.',
  recoveryTooSoon: (when: string) =>
    `Se inició una recuperación de esta cuenta hace menos de 12 horas, y la cuenta rechaza otra hasta entonces. Tus guardianes pueden aprobar una ${when}.`,
  makingKey: 'Creando una clave para este dispositivo…',
  guardianApproves: (label: string) => `${label} está aprobando…`,
  startingRecovery: 'Iniciando la recuperación…',
  clearingExpired: 'Borrando la recuperación vencida…',
  recoveryUncheckable: 'No se puede revisar la recuperación en un bloque aceptado. Vuelve a intentarlo.',
  recoveryInProgress: 'Recuperación en curso',
  recoveryAccountAndKey: (account: string, key: string) =>
    `Cuenta ${account}, clave nueva para este dispositivo ${key}.`,
  checkAgain: 'Volver a revisar',
  initiationUnknown:
    'La solicitud que inicia esta recuperación pudo haber llegado o no. Este dispositivo conserva la clave nueva hasta que se pueda volver a leer Starknet.',
  approvedOnceReadable: (when: string) =>
    `Los guardianes aprobaron. La recuperación se puede completar ${when}, cuando se pueda volver a leer Starknet; conserva el almacenamiento de este navegador hasta entonces, la clave nueva solo vive aquí.`,
  waitPassedUnreadable:
    'El periodo de espera ya pasó. Vuelve a revisar cuando se pueda leer Starknet; completar la recuperación agrega entonces la clave de este dispositivo como propietaria.',
  recoveryComplete:
    'Recuperación completa: la clave de este dispositivo ahora es propietaria de tu cuenta, y todos sus permisos de sesión terminaron.',
  recoveryIsComplete:
    'La recuperación está completa: la clave de este dispositivo es propietaria de la cuenta. Las claves de los dispositivos perdidos también siguen siendo propietarias: abre la cuenta y quítalas.',
  openAccount: 'Abrir la cuenta',
  recoveryNotInFlight:
    'Esta recuperación no está en curso: nunca se inició, un propietario la canceló o se borró. La clave creada aquí nunca se agregó.',
  startOver: 'Empezar de nuevo',
  legacyRecordUncertain:
    'Este registro de recuperación anterior no tiene los detalles de las aprobaciones. La cuenta no muestra la recuperación, y este dispositivo no puede saber si todavía puede iniciarse. Conserva la clave y vuelve a revisar más tarde.',
  recoveryNotShownYet: (latest: string | undefined) =>
    `La cuenta todavía no muestra esta recuperación, pero la solicitud que la inicia todavía puede estar en camino. Este dispositivo conserva la clave nueva hasta que la recuperación aparezca o ya no pueda iniciarse${latest ? ` (${latest} a más tardar)` : ''}.`,
  recoveryTimeRanOut:
    'Se acabó el tiempo para completar esta recuperación: ya no puede agregar la clave creada aquí. Bórrala, y luego los guardianes pueden aprobar una nueva.',
  clearAndStartOver: 'Borrarla y empezar de nuevo',
  waitPassed:
    'El periodo de espera ya pasó. Completar la recuperación agrega la clave de este dispositivo como propietaria y termina todos los permisos de sesión de la cuenta.',
  completeRecovery: 'Completar la recuperación',
  completingRecovery: 'Completando la recuperación…',
  recoverySentNotListed:
    'La recuperación se envió, pero la cuenta todavía no muestra la clave nueva. Vuelve a revisar en un momento.',
  giveUpRecovery: 'Abandonar esta recuperación',
  giveUpQuestion:
    '¿Abandonar esta recuperación? Se borra la clave nueva creada aquí. Si la recuperación está en curso o todavía se inicia, nada más puede completarla, y bloquea otra hasta que un propietario la cancele o venza.',
  yesGiveUp: 'Sí, abandonarla',
  recoveryCompletedKept:
    'La recuperación está completa: la clave creada aquí ahora es propietaria de la cuenta, así que se conserva. Abre la cuenta para iniciar sesión con ella.',

  // guardian-request.ts, guardian-page.ts: guardians on other devices
  addressFirst: 'Primero escribe o pega la dirección.',
  askGuardiansTitle: 'Pide ayuda a tus guardianes',
  askGuardiansIntro:
    'Envíales el enlace y llámalos. Cada uno aprueba en su propio dispositivo y te manda una respuesta.',
  approvalsCount: (n: string, threshold: string) => `${n} de ${threshold} aprobaciones`,
  approvalsWeight: (weight: string, threshold: string) => `Las aprobaciones suman ${weight} de ${threshold}`,
  guardianApproved: (n: string, kind: string) => `Guardián ${n}: ${kind}, aprobó`,
  guardianWaiting: (n: string, kind: string) => `Guardián ${n}: ${kind}, sin respuesta`,
  checkCodeLabel: 'Comparen este código por teléfono',
  checkCodeAsker: 'Léeselo a cada guardián por llamada. Debe ver el mismo.',
  timeToApprove: (left: string, time: string) => `Todas las aprobaciones deben llegar en ${left} (hasta ${time}).`,
  startsAlone: 'La recuperación inicia sola con la última aprobación.',
  shareRequest: 'Compartir la solicitud',
  shareRequestAgain: 'Compartirla de nuevo',
  copyLink: 'Copiar el enlace',
  linkCopied: 'Enlace copiado.',
  requestMessage: (time: string) =>
    `Perdí el acceso a mi cuenta de Kamui y necesito tu aprobación como mi guardián. Por favor llámame antes de aprobar. El enlace sirve hasta ${time}:`,
  approveHere: 'Aprobar con una billetera de este dispositivo',
  noGuardianHere:
    'Ninguna billetera de este navegador es de un guardián que falte por aprobar. Si tienes varias cuentas en tu billetera, elige la correcta y vuelve a intentarlo.',
  pasteAnswer: 'Pega una respuesta',
  addAnswer: 'Agregar la respuesta',
  answerAdded: 'Aprobación agregada.',
  answerKnown: 'Este guardián ya había aprobado.',
  startRecovery: 'Iniciar la recuperación',
  sendAgain: 'Enviarla de nuevo',
  worksWhen: (when: string) => `Este botón funciona ${when}.`,
  approvalsKept: (time: string) =>
    `Tus aprobaciones siguen guardadas en este dispositivo. Tienes hasta ${time} para volver a intentarlo.`,
  waitPastDeadline: (when: string) =>
    `Kamui puede volver a intentarlo ${when}, cuando estas aprobaciones ya hayan vencido. Pide de nuevo a tus guardianes entonces.`,
  requestNotSaved:
    'Este navegador no pudo guardar la clave nueva, así que no se creó ninguna solicitud. Sal de la navegación privada o libera espacio y vuelve a intentarlo.',
  requestEnded:
    'Se acabó el tiempo antes de reunir las aprobaciones. No se inició nada. Pide de nuevo: cada guardián tiene que aprobar la solicitud nueva.',
  requestOutdated:
    'Cambiaron los propietarios o los guardianes de la cuenta, así que estas aprobaciones ya no cuentan. Pide de nuevo.',
  askAgain: 'Pedir de nuevo',
  stopAsking: 'Dejar de pedir',
  stopAskingQuestion:
    '¿Dejar de pedir? Se borran la clave nueva y las aprobaciones de este dispositivo, y el enlace que enviaste deja de servir.',
  yesStopAsking: 'Sí, dejar de pedir',
  linkUnreadable: 'Esto no es un enlace completo de Kamui. Copia el mensaje completo y pégalo de nuevo.',
  linkNewer: 'Este enlace se creó con una versión más nueva de esta página. Recarga y ábrelo de nuevo.',
  linkOtherNetwork: (network: string) => `Este enlace es para ${network}. Ábrelo en ese sitio.`,
  notAnAnswer:
    'Esto no es una respuesta a tu solicitud. La respuesta es el mensaje que recibe el guardián después de aprobar.',
  answerToAnother: 'Esta respuesta es de otra solicitud. Envía a ese guardián el enlace actual.',
  answerRefused: 'La cuenta no acepta esta aprobación. Pide a ese guardián que abra el enlace y apruebe otra vez.',
  answerElsewhere: 'Esta respuesta va en el navegador que pidió la recuperación. Cópiala y pégala ahí.',
  copyAnswer: 'Copiar la respuesta',
  approveTitle: 'Alguien te pide recuperar su cuenta',
  accountShort: (account: string) => `Cuenta ${account}`,
  approveWarning:
    'Llama primero a la persona, a un número que ya tenías. Quien envió este enlace obtiene el control de la cuenta.',
  checkCodeGuardian: 'La persona lo lee en su propia pantalla. Si cambia un solo dígito, no apruebes.',
  spokeTick: 'Hablamos y el código es el mismo',
  tickFirst: 'Llama, compara el código y marca la casilla.',
  approveWith: (wallet: string) => `Aprobar con ${wallet}`,
  approveWithEthereum: 'Aprobar con una billetera de Ethereum',
  approveInWallet: 'Apruébalo en tu billetera. Si no lo ves, ábrela.',
  approveEffect:
    'Con suficientes aprobaciones empiezan siete días en los que un propietario puede cancelar. Tu billetera no paga nada ni da acceso a nada tuyo.',
  noWalletForLink:
    'Este navegador no tiene ninguna billetera. Copia el enlace y ábrelo en el navegador de tu app de billetera, o en la computadora donde la tienes.',
  notAGuardian:
    'Esta billetera no es guardiana de esa cuenta, así que no se aprobó nada. Si tienes varias cuentas en tu billetera, elige la que es guardiana y vuelve a intentarlo.',
  requestExpired: (time: string) => `Esta solicitud terminó (${time}). Pide a la persona que envíe una nueva.`,
  requestStale:
    'La cuenta cambió después de esta solicitud, así que ya no se puede aprobar. Pide a la persona que envíe una nueva.',
  answerTitle: 'Ahora envía tu respuesta',
  answerCounts: (time: string) =>
    `Tu aprobación solo cuenta cuando llega al dispositivo que la pidió. Sirve hasta ${time} y no se puede retirar antes.`,
  sendAnswer: 'Enviar la respuesta',
  sendAnswerAgain: 'Enviarla de nuevo',
  answerMessage: 'Aprobé tu recuperación. Abre este enlace en el navegador donde la pediste:',
  answerCopied: 'Respuesta copiada.',
  answerShared: 'Respuesta compartida. Cuando la persona te confirme que la tiene, puedes cerrar esta página.',
  stepApproved: 'Tus guardianes aprobaron',
  stepWait: (time: string) => `Siete días de espera, hasta ${time}`,
  stepComplete: (time: string) => `Complétala aquí, tienes hasta ${time}`,
  keepNewKey:
    'La clave nueva solo está en este navegador, así que no borres sus datos. Un propietario que aún tenga acceso puede cancelar.',
  worksAfterWait: 'Este botón se activa cuando termine la espera.',
  visitAgainBefore: (time: string) =>
    `Tienes hasta ${time} para volver a abrir esta página. Este navegador puede borrar la clave si pasas siete días sin visitarla.`,
  footerOnStarknet: 'Tu cuenta en Starknet',

  // nfts.ts, nft-reads.ts: the NFTs of the account page, and sending one
  nftHeading: 'NFT',
  nftNote:
    'Kamui solo muestra los NFT de las colecciones de su lista, así que uno que otra colección te envíe sin que lo pidas no aparece aquí. Tampoco carga sus imágenes: eso le diría a quien las aloja que las estás mirando.',
  nftShow: 'Mostrar mis NFT',
  nftReadAgain: 'Volver a leer mis NFT',
  nftReadingAll: 'Leyendo tus NFT…',
  nftNone: 'Kamui no encontró ningún NFT tuyo en las colecciones de su lista.',
  nftNoneHere: 'Kamui no encontró ningún NFT tuyo en esta colección. Si conoces el ID de uno que tienes, búscalo aquí.',
  nftMayHoldMore: 'Puede que tengas aquí más NFT de los que Kamui encontró.',
  nftCollectionUnread:
    'Kamui no pudo leer esta colección, así que no puede decir qué tienes en ella. Vuelve a intentarlo en unos minutos.',
  nftUnnamed: 'Colección sin nombre',
  nftSend: 'Enviar',
  nftSendOne: (name: string, id: string) => `Enviar ${name} ${id}`,
  nftIdNotListed: 'ID de un NFT que no aparece en la lista',
  nftFind: 'Buscarlo',
  nftIdNotWhole: 'El ID de un NFT es un número entero.',
  nftReadingOne: 'Leyendo el NFT…',
  nftNotHeld: 'Tu cuenta no tiene este NFT.',
  nftSendHeading: 'Enviar un NFT',
  nftRowCollection: 'Colección',
  nftRowId: 'ID',
  nftRowAmount: 'Cantidad',
  nftRowFrom: 'Desde',
  nftRowFee: 'Comisión',
  nftFeePaid: 'la paga Kamui',
  nftRecipient: 'Enviar a (dirección de Starknet)',
  nftAmountHeld: (held: string) => `Cantidad (tienes ${held})`,
  nftAmountOfHeld: (amount: string, held: string) => `${amount} de los ${held} que tienes`,
  nftReview: 'Revisar',
  nftAmountWrong: (held: string) => `La cantidad debe ser un número entero de 1 a ${held}.`,
  nftCheckingAddress: 'Comprobando la dirección…',
  nftNotAnAddress: 'Esa no es una dirección de Starknet. Empieza con 0x.',
  nftAddressTypo: 'Esa dirección tiene un error: sus mayúsculas no coinciden con el resto. Cópiala otra vez.',
  nftToYourself: 'Esa es tu propia cuenta. El NFT ya está ahí.',
  nftToCollection: 'Esa es la dirección de la colección de NFT, no la de una persona. Un NFT enviado ahí se perdería.',
  nftToNobody:
    'No existe ninguna cuenta en esa dirección en esta red, así que el NFT podría perderse. Revisa la dirección. Si es una billetera nueva, la persona dueña tiene que usarla una vez primero.',
  nftApproveHeading: '¿Enviar este NFT?',
  nftApproveWarning:
    'Sale de tu cuenta para siempre: solo quien lo recibe puede devolverlo. Compara la dirección completa con la que te dieron.',
  nftNotAnAccount:
    'Esta dirección no indica que sea una cuenta. Si es de una aplicación o de un token, el NFT puede quedar atrapado ahí para siempre. Aprueba solo si tienes la certeza.',
  nftSending: 'Enviando el NFT…',
  nftStillHere:
    'La transacción se completó, pero la colección todavía dice que el NFT está en tu cuenta. Recarga la página antes de volver a intentarlo.',
  nftSent: (name: string, id: string) => `Se envió ${name} ${id}.`,
  nftSentSome: (amount: string, name: string, id: string) => `Se enviaron ${amount} de ${name} ${id}.`,
  nftChange: 'Cambiar',

  // login-waiting.ts, login.ts: a sign-in that waits, because the owners chose a waiting period
  loginWaitingHeading: 'Este dispositivo espera para entrar a tu cuenta',
  loginWaitingUntil: (when: string) =>
    `Esta cuenta hace esperar a un dispositivo nuevo antes de agregarlo. Este dispositivo se puede agregar ${when}.`,
  loginWaitingReady: (until: string) =>
    `El periodo de espera terminó. Termina de agregar este dispositivo antes del ${until}, o tendrás que iniciar sesión y esperar otra vez.`,
  loginWaitingKeep:
    'Puedes cerrar esta página. Vuelve en este mismo navegador y no borres sus datos: guarda la clave creada para este inicio de sesión. Cualquier dispositivo con la sesión iniciada puede cancelarlo.',
  finishSignIn: 'Terminar de iniciar sesión',
  finishingSignIn: 'Agregando este dispositivo a tu cuenta…',
  signInAnotherWay: 'Iniciar sesión de otra forma',
  loginWaitEnded:
    'El inicio de sesión que esperaba en este dispositivo terminó sin completarse: un dispositivo con la sesión iniciada lo canceló, cambiaron los propietarios de la cuenta, o se acabó su tiempo. Este dispositivo no se agregó. Inicia sesión otra vez para empezar una nueva espera.',
  loginWaitsHere: (when: string) =>
    `Esa cuenta hace esperar a un dispositivo nuevo antes de agregarlo. Vuelve a iniciar sesión en ella desde aquí para terminar. La espera termina ${when}.`,
  loginSentNotListed:
    'La solicitud se envió, pero la cuenta todavía no muestra este dispositivo. Vuelve a revisar en un momento.',
  loginNotWaiting:
    'Ningún inicio de sesión de este dispositivo espera ya en tu cuenta, así que no se envió nada. Se canceló, se acabó su tiempo, o ya terminó. Recarga la página.',
  loginNotReady: 'El periodo de espera de este inicio de sesión todavía no termina. No se envió nada.',
  loginRefused:
    'Tu cuenta se negó a agregar este dispositivo, así que no se envió nada. La razón habitual: sus propietarios cambiaron mientras tanto. Recarga la página.',
  loginRelayPending:
    'Kamui todavía está enviando una solicitud anterior de este inicio de sesión. Espera un minuto y vuelve a revisar.',
  // recovery-notice.ts: a sign-in that waits, shown to the devices that can cancel it
  loginNoticeHeading: 'Un dispositivo nuevo espera para entrar a esta cuenta',
  loginNoticeStarted: (service: string) => `Alguien inició sesión con tu cuenta de ${service} en un dispositivo nuevo.`,
  loginNoticeNotYou: 'Si no fuiste tú, cancélalo ahora.',
  loginNoticeAgain: (service: string) =>
    `Ya cancelaste uno antes. Si tampoco iniciaste este, alguien puede usar tu cuenta de ${service}: cambia su contraseña y cierra la sesión de los dispositivos que no reconoces.`,
  cancelLogin: 'Cancelar este inicio de sesión',
  cancellingLogin: 'Cancelando el inicio de sesión…',
  loginCancelled: 'Inicio de sesión cancelado.',
  loginMayStartAgain: 'Se puede iniciar otro en cualquier momento. También espera, y puedes cancelarlo aquí.',
  loginNotStartedByYou: (service: string) =>
    `Si no lo iniciaste, alguien puede usar tu cuenta de ${service}: cambia su contraseña y cierra la sesión de los dispositivos que no reconoces.`,
  // login-delay.ts: the waiting period, on the account page
  delayHeading: 'Periodo de espera para dispositivos nuevos',
  delayNote: (services: string) =>
    `Un inicio de sesión con ${services} en un dispositivo nuevo agrega ese dispositivo a tu cuenta al instante. Con un periodo de espera, primero espera, la página de tu cuenta lo muestra, y cualquier dispositivo con la sesión iniciada puede cancelarlo. No afecta a las llaves de acceso que ya agregaste.`,
  delayCost:
    'Si pierdes todos tus dispositivos y llaves de acceso, tú también esperas todo este tiempo. Quien tenga una de tus claves puede cancelar tu inicio de sesión y dejarte fuera. Kamui no envía ningún mensaje cuando un inicio de sesión espera: abre esta página para verlo.',
  delayNow: (period: string) => `Un dispositivo nuevo espera ${period}.`,
  delayNowNone: 'No hay periodo de espera: un dispositivo nuevo se agrega al instante.',
  delayNext: (period: string, when: string) =>
    `Esto cambia a ${period} ${when}. Agregar o quitar un propietario antes de ese momento descarta este cambio.`,
  delayNextNone: (when: string) =>
    `El periodo de espera se quita ${when}. Agregar o quitar un propietario antes de ese momento descarta este cambio.`,
  delayDrop: 'Descartar este cambio',
  delayDropped: 'Se descartó el cambio del periodo de espera.',
  delayChoice: (period: string) => `Esperar ${period}`,
  delayChoiceNone: 'Sin periodo de espera',
  delayQuestion: (period: string, notice: string) =>
    `¿Hacer que un dispositivo nuevo espere ${period} antes de entrar a tu cuenta? El cambio entra en vigor después de ${notice}.`,
  delayQuestionNone: (notice: string) =>
    `¿Permitir que un dispositivo nuevo entre a tu cuenta al instante? El cambio entra en vigor después de ${notice}.`,
  delayChanging: 'Cambiando el periodo de espera…',
  delayRequested: (notice: string) =>
    `El periodo de espera cambia después de ${notice}. Hasta entonces puedes descartar el cambio.`,
  delayDroppedByOwners: 'También descarta el cambio del periodo de espera que pediste.',
  // home.ts: keeping the sessions when an owner is added
  addPasskeyChoice:
    '¿Agregar una llave de acceso a tu cuenta? Tus sitios pueden seguir conectados. Termina sus permisos de sesión si crees que alguien más usó tu cuenta.',
  addWalletChoice: (wallet: string) =>
    `¿Agregar ${wallet} como propietaria de tu cuenta? Te pedirá firmar una vez. Tus sitios pueden seguir conectados. Termina sus permisos de sesión si crees que alguien más usó tu cuenta.`,
  addEthereumChoice:
    '¿Agregar tu billetera de Ethereum como propietaria de tu cuenta? Te pedirá firmar un mensaje una vez. Tus sitios pueden seguir conectados. Termina sus permisos de sesión si crees que alguien más usó tu cuenta.',
  addAndEndSessions: 'Agregar y terminar los permisos de sesión',
  addAndKeepSessions: 'Agregar y conservar los permisos de sesión',
  passkeyLivesOnChoice:
    'Una llave de acceso vive en este dispositivo, en una llave de seguridad, en tu teléfono o en tu administrador de contraseñas, e inicia tu sesión en otro dispositivo al instante. Cuando agregas una, eliges si terminan los permisos de sesión de tu cuenta.',
  walletIsOwnerChoice:
    'Una billetera que agregas es propietaria: puede aprobar sesiones, firmar por tu cuenta y quitar a otros propietarios. Cuando agregas una, eliges si terminan los permisos de sesión de tu cuenta.',

  // guardian-invite.ts: a friend becomes a guardian from their own device
  inviteGuardian: 'Invitar a un guardián',
  inviteIntro:
    'Envía este enlace a una persona de confianza. Necesita una billetera de Starknet o de Ethereum. Puedes enviar el mismo enlace a varias personas.',
  inviteNext: 'Cada una te manda una respuesta. Ábrela aquí para agregarla.',
  shareInvitation: 'Compartir la invitación',
  shareInvitationAgain: 'Compartirla de nuevo',
  inviteMessage: (account: string) =>
    `Quiero que seas guardián de mi cuenta de Kamui ${account}. Si pierdo el acceso, puedes ayudarme a volver a entrar. Guarda este mensaje: tiene la dirección de mi cuenta.`,
  invitedTitle: '¿Quieres ser guardián de esta cuenta?',
  invitedText:
    'Si quien tiene la cuenta pierde el acceso, puedes aprobar que reciba una clave nueva. No puedes mover nada de la cuenta. Usa una billetera que vayas a conservar.',
  invitedSigns: 'Tu billetera firma un mensaje para mostrar que puede aprobar. No paga nada.',
  invitedTooLate: 'Esta cuenta ya tiene todos los guardianes que puede tener.',
  invitedNeedsStarknet:
    'Esta cuenta solo acepta billeteras de Starknet como guardianes. Copia el enlace y ábrelo en un navegador que tenga una.',
  invitedAlready: 'Esta billetera ya es guardiana de esa cuenta. No tienes que hacer nada más.',
  invitedIsOwner:
    'Esta billetera es propietaria de esa cuenta, y un propietario no puede ser también guardián. Usa otra billetera.',
  acceptWith: (wallet: string) => `Aceptar con ${wallet}`,
  acceptWithEthereum: 'Aceptar con una billetera de Ethereum',
  acceptMessage: 'Acepto ser tu guardián. Abre este enlace donde tienes tu sesión de Kamui:',
  acceptedText:
    'Serás guardián cuando la persona te agregue y lo termine 48 horas después. Conserva esta billetera y este mensaje.',
  checkCodeFriend: 'Léeselo a quien te invitó. Debe ver el mismo.',
  addFriendTitle: '¿Agregar a este guardián?',
  checkCodeOwner: 'Tu guardián ve el mismo código. Compárenlo por llamada, para que nadie ocupe su lugar.',
  addFriend: 'Agregar como guardián',
  addFriendEffect: 'Lo terminas aquí 48 horas después. Desde entonces puede aprobar una recuperación de tu cuenta.',
  acceptanceElsewhere:
    'Esta respuesta va donde tienes abierta la sesión de esa cuenta. Inicia sesión aquí y vuelve a abrir el enlace, o cópialo y ábrelo allá.',
  friendAlreadyProposed:
    'Este guardián ya está propuesto. Termina de agregarlo en la página de tu cuenta cuando pasen las 48 horas.',
  oneIsEnough: (count: string) =>
    `Cualquiera de tus ${count} guardianes puede iniciar una recuperación por su cuenta. Abajo puedes pedir que aprueben más.`,
};
