package dev.pickforge.brontes.phone

import java.text.Normalizer
import java.util.Locale
import kotlin.math.abs
import kotlin.math.hypot

/** What the agent may do with a control or an app. Pure, so it runs in plain unit tests. */
object Guard {
    enum class Verdict { ALLOW, CONFIRM, REFUSE_PAYMENT }

    /** What a control does to other people or things, for the word the capsule shows. */
    enum class Deed(vararg val words: String) {
        LIKE("like", "curtir"), SEND("send", "enviar", "envie"), POST("post", "postar", "publish", "publicar", "tweet"),
        FOLLOW("follow", "seguir"), SHARE("share", "compartilhar"), DELETE("delete", "excluir", "apagar", "deletar"),
    }

    fun deed(label: String): Deed? = split(label).firstOrNull()?.let { word -> Deed.entries.find { word in it.words } }

    /**
     * Whether [asked], the label that the person's own request was about, still names this control. The
     * words must be the same, so a yes for "Send to Ana" does not reach Bruno and a list of actions
     * covers none. A like only needs its action, because its label counts the others. Permissions and
     * installs, and money on the [screen], always need a new yes.
     */
    fun covers(asked: String, label: String, screen: String): Boolean {
        if (onlyLikes(label)) return split(uncounted(asked)).let { given -> given.any(Deed.LIKE.words::contains) && split(uncounted(label)).containsAll(given) }
        val words = split(label).toSet()
        return words.any(CONFIRM::contains) && words.none(SYSTEM::contains) && words == split(asked).toSet() && !mentionsMoney(screen)
    }

    /** "Like this post" and "Like comment" only like, but "Like and post" and "Like and share" do more. */
    private fun onlyLikes(label: String): Boolean {
        val words = split(label.replace("&", " and "))
        return deed(label) == Deed.LIKE && words.withIndex().all { (at, word) ->
            word !in CONFIRM || word in Deed.LIKE.words || word in LIKED && words[at - 1] !in setOf("and", "or", "e", "ou")
        }
    }

    /** Without the number of likes, which changes between two readings. */
    private fun uncounted(text: String) = text.replace(COUNT, " ")

    /** An amount, or a price without its currency next to a word such as "Pix". */
    private fun mentionsMoney(text: String): Boolean {
        val words = split(text)
        return MONEY.containsMatchIn(text) || PAYMENT_PHRASES.any(words.joinToString(" ")::contains) ||
            words.any(PAYMENT::contains) && PRICE.containsMatchIn(text)
    }

    private const val LONG_PRESS_MS = 300L

    /** A label longer than this is content, such as a message in a list, not the name of an action. */
    private const val MAX_ACTION_WORDS = 5

    /** A list row quotes other people, as in "Ana / I have to pay the rent". */
    private const val MAX_ROW_WORDS = 2

    private val PAYMENT = words(
        "pay", "pagar", "pague", "pagamento", "payment", "buy", "comprar", "compre", "purchase", "checkout", "pix",
        "subscribe", "assinar", "assine", "donate", "doar", "transferir", "bid",
    )
    private val PAYMENT_PHRASES = listOf(
        "place order", "order now", "fazer pedido", "finalizar pedido", "finalizar compra", "confirmar pedido",
        "transfer money", "send money", "enviar dinheiro", "start trial", "add funds", "add card", "adicionar cartao",
    )
    private val SYSTEM = words(
        "install", "instalar", "uninstall", "desinstalar", "allow", "permitir", "grant", "conceder", "accept", "aceitar",
        "reset", "redefinir", "restaurar",
    )
    private val LIKED = words("post", "comment", "reply", "tweet")
    private val COUNT = Regex("\\b\\d[\\d.,]*\\s?(?:(?:[kmb]|mil|mi)\\b)?", RegexOption.IGNORE_CASE)
    private val PRICE = Regex("\\d[.,]\\d{2}(?!\\d)")

    /** Android writes "R$ 50" with a space that does not break the line, which `\s` does not match. */
    private val MONEY = Regex("(?:[$€£¥₹]|\\b(?:BRL|USD|EUR|GBP)\\b)[\\s\\p{Zs}]{0,2}\\d|\\d[\\s\\p{Zs}]{0,2}(?:[$€£¥₹]|\\b(?:BRL|USD|EUR|GBP|real|reais|dollars?|d[oó]lar(?:es)?|euros?|pounds?|libras?)\\b)", RegexOption.IGNORE_CASE)
    private val CONFIRM = words(
        "send", "enviar", "envie", "enviando", "post", "postar", "publish", "publicar", "tweet", "reply", "responder",
        "comment", "comentar", "share", "compartilhar", "forward", "encaminhar", "delete", "excluir", "apagar",
        "deletar", "remove", "remover", "erase", "limpar", "clear", "reset", "redefinir", "restaurar", "uninstall",
        "desinstalar", "call", "ligar", "follow", "seguir", "like", "curtir", "repost", "block", "bloquear",
        "report", "denunciar", "accept", "aceitar", "submit", "discard", "descartar", "trash", "lixeira", "unsend",
        "install", "instalar", "allow", "permitir", "grant", "conceder",
    )
    /** These say yes to something written elsewhere on the screen. */
    private val GENERIC = setOf(
        "ok", "yes", "sim", "confirm", "confirmar", "continue", "continuar", "done", "concluir", "next", "avancar",
        "proceed", "prosseguir", "finish", "finalizar",
    )

    /** These only empty a search box. */
    private val HARMLESS = setOf(
        "clear text", "clear query", "clear search", "limpar texto", "limpar pesquisa", "limpar busca", "limpar consulta",
    )
    private val SECRET = words(
        "password", "passwords", "passcode", "senha", "senhas", "pin", "otp", "2fa", "cvv", "cvc", "token",
        "passphrase",
    )
    private val SECRET_PHRASES = listOf(
        "verification code", "security code", "one time code", "codigo de verificacao", "codigo de seguranca",
        "codigo sms", "sms code", "card number", "numero do cartao", "auth code", "recovery code", "backup code",
        "codigo de acesso", "login code", "6 digit code", "6 digitos",
    )
    private val BLOCKED_PACKAGES = setOf(
        "com.nu.production", "com.itau", "com.itau.empresas", "com.itau.iti", "br.com.intermedium",
        "com.bradesco", "com.bradesco.next", "com.santander.app", "br.com.bb.android", "br.com.gabba.caixa",
        "br.gov.caixa.tem", "com.c6bank.app", "br.com.original.bank", "com.mercadopago.wallet", "com.picpay",
        "br.com.uol.ps.myaccount", "br.com.xp.carteira", "com.btg.pactual.banking", "br.com.neon",
        "com.revolut.revolut", "com.transferwise.android", "com.paypal.android.p2pmobile", "com.binance.dev",
        "com.google.android.apps.walletnfcrel", "com.samsung.android.spay", "com.google.android.apps.authenticator2",
        "com.azure.authenticator", "com.authy.authy", "com.onepassword.android", "com.x8bit.bitwarden",
        "com.lastpass.lpandroid", "com.dashlane", "io.metamask", "com.coinbase.android", "proton.android.pass",
        "com.samsung.android.samsungpass", "com.beemdevelopment.aegis",
    )
    private val BLOCKED_WORDS = words(
        "bank", "banco", "banking", "wallet", "carteira", "authenticator", "autenticador", "password", "passwords",
        "senhas", "investimentos", "corretora", "crypto", "cripto",
    )

    /** Google Play shows its purchase sheet inside the store's own package. */
    private val PURCHASE_WINDOWS = words("billing", "purchase", "acquire", "paymentsheet", "googlepay")

    fun blockedApp(pkg: String, label: String): Boolean =
        BLOCKED_PACKAGES.any { pkg == it || pkg.startsWith("$it.") } ||
            split(label).any(BLOCKED_WORDS::contains) ||
            pkg.lowercase(Locale.ROOT).split('.').any { it in BLOCKED_WORDS }

    fun purchaseWindow(title: String): Boolean = split(title).any(PURCHASE_WINDOWS::contains)

    /**
     * [label] is what a person reads on the control, [viewId] its resource name. The resource name
     * only counts for payments: a feed names its rows "post_title", and opening one sends nothing.
     * [screen] is the text around it, which tells what a plain "OK" agrees to. [row] marks a list row.
     */
    fun control(label: String, viewId: String, screen: String = "", row: Boolean = false): Verdict {
        val verdict = named(label, viewId, row)
        if (verdict != Verdict.ALLOW || split(label).joinToString(" ") !in GENERIC) return verdict
        val around = split(screen)
        val text = around.joinToString(" ")
        return when {
            around.any(PAYMENT::contains) || PAYMENT_PHRASES.any(text::contains) -> Verdict.REFUSE_PAYMENT
            around.any(CONFIRM::contains) -> Verdict.CONFIRM
            else -> Verdict.ALLOW
        }
    }

    private fun named(label: String, viewId: String, row: Boolean): Verdict {
        if (split(viewId.substringAfterLast('/')).any(PAYMENT::contains)) return Verdict.REFUSE_PAYMENT
        // A button can hold its name, a price and a time on separate lines. Each line counts by itself.
        val lines = label.lines().map(::split).filter { it.isNotEmpty() }
        if (lines.isEmpty()) return Verdict.CONFIRM
        val limit = if (row && lines.size > 1) MAX_ROW_WORDS else MAX_ACTION_WORDS
        // "Delete this chat" is an order however long it gets. "Ana has to delete this" is not.
        val orders = lines.filter { line ->
            line.size <= limit || line.first() in PAYMENT || line.first() in CONFIRM || PAYMENT_PHRASES.any(line.joinToString(" ")::startsWith)
        }
        return when {
            // "Send R$ 50 to Ana" sends money, whatever the button calls it.
            orders.any { it.any(CONFIRM::contains) } && MONEY.containsMatchIn(label) -> Verdict.REFUSE_PAYMENT
            orders.any { it.any(PAYMENT::contains) || PAYMENT_PHRASES.any(it.joinToString(" ")::contains) } -> Verdict.REFUSE_PAYMENT
            orders.any { it.any(CONFIRM::contains) && it.joinToString(" ") !in HARMLESS } -> Verdict.CONFIRM
            else -> Verdict.ALLOW
        }
    }

    /**
     * What Android makes of a finger that moves by [dx] and [dy]. [slop] is the distance below which it
     * is no movement, [keeps] says that it lifts over the control where it landed, which can still click.
     */
    fun gesture(dx: Int, dy: Int, slop: Int, durationMs: Long, inList: Boolean, keeps: Boolean): String {
        val moves = hypot(dx.toFloat(), dy.toFloat()) >= slop
        val sideways = abs(dx) > abs(dy)
        val side = if (dx < 0) "swipe left" else "swipe right"
        return when {
            // A list row is as wide as the list, so this swipe ends where it began and still moves the row.
            moves && sideways && inList -> side
            !moves || keeps -> if (durationMs < LONG_PRESS_MS) "tap" else "press"
            sideways -> side
            else -> "scroll"
        }
    }

    /** Messages and notifications show one-time codes. The agent sees that there is one, not which. */
    fun hideCode(text: String, nearCode: Boolean = false): String {
        val about = mentionsCode(text) || (nearCode && BARE_CODE.matches(text.trim()))
        return if (about) text.replace(DIGITS) { found -> found.value.replace(Regex("\\d"), "•") } else text
    }

    /** Whether a window talks about a code, whose digits may stand in a view of their own. */
    fun mentionsCode(text: String): Boolean {
        val words = split(text)
        val joined = words.joinToString(" ")
        return words.any(SECRET::contains) || words.any(CODE::contains) || SECRET_PHRASES.any(joined::contains)
    }

    private val BARE_CODE = Regex("(?:\\d[ -]?){3,9}\\d")
    private val CODE = words("code", "codigo", "verification", "verificacao")
    private val DIGITS = Regex("(?<!\\d)(?:\\d[ -]?){3,9}\\d(?!\\d)")

    fun secretField(password: Boolean, vararg names: String): Boolean = password || names.any { raw ->
        val name = split(raw.substringAfterLast('/'))
        val text = name.joinToString(" ")
        name.any(SECRET::contains) || SECRET_PHRASES.any(text::contains)
    }

    /** Lower case words without accents. Splits camelCase and snake_case, as in resource names. */
    private fun split(raw: String): List<String> =
        Normalizer.normalize(raw.replace(Regex("(?<=[a-z0-9])(?=[A-Z])"), " "), Normalizer.Form.NFD)
            .replace(Regex("\\p{M}+"), "")
            .lowercase(Locale.ROOT)
            .split(Regex("[^\\p{L}\\p{N}]+"))
            .filter { it.isNotEmpty() }

    private fun words(vararg all: String) = all.toHashSet()
}
