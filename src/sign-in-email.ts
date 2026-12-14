// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Accelerate Technology Establishment
import { emailTemplate, type InlineGif } from "./email-template.ts";
import { signInArt } from "./sign-in-art.ts";

const illustration: InlineGif = {
  disposition: "inline",
  filename: "doedesk.gif",
  contentId: "letter@doedesk.com",
  type: "image/gif",
  content: Uint8Array.from(atob(signInArt), (c) => c.charCodeAt(0)),
};

interface Words {
  subject: string;
  heading: string;
  validity: string;
  button: string;
  note: string;
  deletion: string;
}

const copy = {
  en: {
    subject: "Sign in to DoeDesk",
    heading: "Your sign-in link",
    validity: "This link works once and expires in 15 minutes.",
    button: "Sign in to DoeDesk",
    note: "If you didn’t request this link, you can ignore this email.",
    deletion: "Only sign in if you asked to delete your account.",
  },
  ar: {
    subject: "رابط تسجيل الدخول إلى DoeDesk",
    heading: "رابط تسجيل الدخول",
    validity: "استخدم الرابط مرة واحدة خلال 15 دقيقة.",
    button: "تسجيل الدخول إلى DoeDesk",
    note: "إذا لم تطلب رابط الدخول، فتجاهل هذه الرسالة.",
    deletion: "هذا الرابط خاص بطلب حذف حسابك.",
  },
  de: {
    subject: "Bei DoeDesk anmelden",
    heading: "Dein Anmeldelink",
    validity: "Der Link gilt 15 Minuten und kann nur einmal verwendet werden.",
    button: "Bei DoeDesk anmelden",
    note: "Falls du den Link nicht angefordert hast, kannst du diese E-Mail ignorieren.",
    deletion: "Mit dieser Anmeldung bestätigst du deine Identität für die Löschung deines Kontos.",
  },
  es: {
    subject: "Inicia sesión en DoeDesk",
    heading: "Tu enlace de acceso",
    validity: "Puedes usar este enlace una sola vez durante los próximos 15 minutos.",
    button: "Iniciar sesión en DoeDesk",
    note: "Si no solicitaste este enlace, puedes ignorar este correo.",
    deletion: "Este inicio de sesión forma parte de una solicitud para eliminar tu cuenta.",
  },
  fr: {
    subject: "Connexion à DoeDesk",
    heading: "Votre lien de connexion",
    validity: "Ce lien est valable 15 minutes et ne peut servir qu’une fois.",
    button: "Se connecter à DoeDesk",
    note: "Si vous n’avez pas demandé ce lien, vous pouvez ignorer cet e-mail.",
    deletion: "Cette connexion fait suite à une demande de suppression de votre compte.",
  },
  ja: {
    subject: "DoeDesk へのログイン",
    heading: "ログイン用リンク",
    validity: "このリンクは15分以内に1回だけ使用できます。",
    button: "DoeDesk にログイン",
    note: "このメールに心当たりがない場合は、何もせずに破棄してください。",
    deletion: "アカウント削除の手続きに必要なログインです。",
  },
  ko: {
    subject: "DoeDesk 로그인 링크",
    heading: "로그인 링크",
    validity: "이 링크는 15분 이내에 한 번만 사용할 수 있습니다.",
    button: "DoeDesk에 로그인",
    note: "직접 요청한 링크가 아니라면 이 이메일을 무시하세요.",
    deletion: "계정 삭제 요청에 따른 로그인입니다.",
  },
  pl: {
    subject: "Logowanie do DoeDesk",
    heading: "Twój link do logowania",
    validity: "Link jest ważny przez 15 minut i można go użyć tylko raz.",
    button: "Zaloguj się do DoeDesk",
    note: "Jeśli to nie Ty prosisz o link, zignoruj tę wiadomość.",
    deletion: "To logowanie jest związane z prośbą o usunięcie konta.",
  },
  "pt-BR": {
    subject: "Entre no DoeDesk",
    heading: "Seu link de acesso",
    validity: "Este link só pode ser usado uma vez e expira em 15 minutos.",
    button: "Entrar no DoeDesk",
    note: "Se você não solicitou este link, ignore este e-mail.",
    deletion: "Este acesso faz parte de uma solicitação de exclusão da sua conta.",
  },
  ru: {
    subject: "Вход в DoeDesk",
    heading: "Ссылка для входа",
    validity: "Ссылка действует 15 минут. Воспользоваться ею можно только один раз.",
    button: "Войти в DoeDesk",
    note: "Если вы не запрашивали ссылку, просто проигнорируйте это письмо.",
    deletion: "Этот вход связан с запросом на удаление вашей учётной записи.",
  },
  sv: {
    subject: "Logga in på DoeDesk",
    heading: "Din inloggningslänk",
    validity: "Länken gäller i 15 minuter och kan bara användas en gång.",
    button: "Logga in på DoeDesk",
    note: "Om du inte bad om länken kan du bortse från det här mejlet.",
    deletion: "Den här inloggningen gäller en begäran om att radera ditt konto.",
  },
  zh: {
    subject: "登录 DoeDesk",
    heading: "你的登录链接",
    validity: "此链接在 15 分钟内有效，且只能使用一次。",
    button: "登录 DoeDesk",
    note: "如果你没有申请登录链接，请忽略这封邮件。",
    deletion: "本次登录用于验证删除账户的请求。",
  },
} satisfies Record<string, Words>;

function language(value: unknown): keyof typeof copy {
  const base = typeof value === "string" ? value.trim().split(/[-_]/, 1)[0]?.toLowerCase() : "";
  if (base === "pt") return "pt-BR";
  return base && Object.hasOwn(copy, base) ? (base as keyof typeof copy) : "en";
}

export function signInEmail(
  link: string,
  requested: unknown,
  options: { deletion?: boolean; organizationSubject?: string } = {},
) {
  const locale = language(requested);
  const words = copy[locale];
  const subject = options.organizationSubject ?? words.subject;
  return emailTemplate({
    locale,
    subject,
    heading: options.organizationSubject ?? words.heading,
    paragraphs: options.deletion ? [words.deletion, words.validity] : [words.validity],
    action: { label: words.button, href: link },
    note: words.note,
    illustration,
  });
}
