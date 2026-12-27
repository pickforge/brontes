package dev.pickforge.brontes.phone

import java.text.Normalizer
import java.util.Locale

/** What the agent may do with a control or an app. Pure, so it runs in plain unit tests. */
object Guard {
    enum class Verdict { ALLOW, CONFIRM, REFUSE_PAYMENT }

    /** A label longer than this is content, such as a message in a list, not the name of an action. */
    private const val MAX_ACTION_WORDS = 5

    private val PAYMENT = words(
        "pay", "pagar", "pague", "pagamento", "payment", "buy", "comprar", "compre", "purchase", "checkout", "pix",
        "subscribe", "assinar", "assine", "donate", "doar", "transferir", "bid",
    )
    private val PAYMENT_PHRASES = listOf(
        "place order", "order now", "fazer pedido", "finalizar pedido", "finalizar compra", "confirmar pedido",
        "transfer money", "send money", "enviar dinheiro", "start trial", "add funds", "add card", "adicionar cartao",
    )
    private val CONFIRM = words(
        "send", "enviar", "envie", "enviando", "post", "postar", "publish", "publicar", "tweet", "reply", "responder",
        "comment", "comentar", "share", "compartilhar", "forward", "encaminhar", "delete", "excluir", "apagar",
        "deletar", "remove", "remover", "erase", "limpar", "clear", "reset", "redefinir", "restaurar", "uninstall",
        "desinstalar", "call", "ligar", "follow", "seguir", "like", "curtir", "repost", "block", "bloquear",
        "report", "denunciar", "accept", "aceitar", "submit", "discard", "descartar", "trash", "lixeira", "unsend",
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
     */
    fun control(label: String, viewId: String): Verdict {
        val name = split(label)
        val id = split(viewId.substringAfterLast('/'))
        val short = name.size <= MAX_ACTION_WORDS
        val text = name.joinToString(" ")
        return when {
            short && (name.any(PAYMENT::contains) || PAYMENT_PHRASES.any(text::contains)) -> Verdict.REFUSE_PAYMENT
            id.any(PAYMENT::contains) -> Verdict.REFUSE_PAYMENT
            name.isEmpty() -> Verdict.CONFIRM
            short && name.any(CONFIRM::contains) && text !in HARMLESS -> Verdict.CONFIRM
            else -> Verdict.ALLOW
        }
    }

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
