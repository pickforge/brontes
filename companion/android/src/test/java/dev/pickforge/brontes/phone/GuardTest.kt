package dev.pickforge.brontes.phone

import dev.pickforge.brontes.phone.Guard.Verdict.ALLOW
import dev.pickforge.brontes.phone.Guard.Verdict.CONFIRM
import dev.pickforge.brontes.phone.Guard.Verdict.REFUSE_PAYMENT
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class GuardTest {
    private fun check(expected: Guard.Verdict, vararg labels: String) = labels.forEach { assertEquals(it, expected, Guard.control(it, "")) }

    @Test fun paymentsAreRefusedEvenWithoutAReadableName() {
        check(REFUSE_PAYMENT, "Pagar", "Comprar agora", "Buy now", "Pix", "Place order", "Adicionar cartão", "SUBSCRIBE", "Finalizar compra")
        assertEquals(REFUSE_PAYMENT, Guard.control("", "com.shop:id/buyButton"))
        assertEquals(REFUSE_PAYMENT, Guard.control("R$ 20", "com.shop:id/btn_checkout"))
    }

    @Test fun actionsThatReachPeopleOrDeleteNeedAYes() {
        check(CONFIRM, "Enviar", "Send message", "Excluir conversa", "Apagar", "Delete", "Publicar", "Ligar para casa", "Remover item", "")
    }

    @Test fun aRequestCoversOnlyTheActionItNames() {
        assertTrue(Guard.covers("like", "Like video. 638.6K likes", "Shoes from $ 50"))
        assertTrue(Guard.covers("Excluir conversa", "Excluir conversa", "Ana"))
        assertTrue(Guard.covers("like", "Like this post", ""))
        assertTrue(Guard.covers("Like", "Like Ana's comment, 12 likes", ""))
        assertTrue(Guard.covers("Like", "Like comment", ""))
        assertTrue(Guard.covers("Like video. 999.9K likes", "Like video. 1M likes", ""))
        assertTrue(Guard.covers("Curtir. 1\u00A0mil curtidas", "Curtir. 999 curtidas", ""))
        assertTrue(Guard.covers("Follow Ana", "Follow Ana", "12 followers"))
        for ((asked, label) in listOf(
            "like" to "Delete", "like" to "Like and share", "like" to "Like this and post", "Like" to "Like & comment", "Like Ana's post" to "Like Bruno's post", "Call 555-0100" to "Call 911", "Enviar para @ana_2" to "Enviar para @2_ana", "Enviar para @ana1" to "Enviar para @bruno2", "Excluir 2 fotos" to "Excluir 20 fotos", "" to "Send", "ok" to "OK", "send" to "",
            "Send to Ana" to "Send to Bruno", "Excluir conversa" to "Excluir todas as conversas",
            "Send to Bruno" to "Send to", "don't delete, just like" to "Delete", "like send delete" to "Like", "Allow" to "Allow", "Install" to "Install",
        )) assertFalse("$asked / $label", Guard.covers(asked, label, ""))
        assertFalse(Guard.covers("Enviar", "Enviar", "Enviar dinheiro\nAna"))
        assertFalse(Guard.covers("Send", "Send", "Amount\n€ 20"))
        assertFalse(Guard.covers("Enviar", "Enviar", "Valor\nR$\u00A050,00"))
        assertFalse(Guard.covers("Enviar", "Enviar", "Pix\nPara Ana\n50,00"))
        assertTrue(Guard.covers("Enviar", "Enviar", "Ana: me manda o pix?"))
        check(REFUSE_PAYMENT, "Enviar R$ 50 para Ana", "Enviar R$\u00A050,00 para Ana", "Send 50$", "Enviar 50 dolares", "Send $20", "Send 20 USD", "Enviar 1 real para Ana", "Send 1 dollar")
        assertEquals(Guard.Deed.LIKE, Guard.deed("Like video. 638.6K likes"))
        assertEquals(null, Guard.deed("Read or add comments. 32 comments"))
    }

    @Test fun ordinaryControlsAndContentPass() {
        check(ALLOW, "Adicionar", "Search", "Configurações", "Wi-Fi", "Limpar pesquisa", "Voltar", "Postura", "Compartilhado comigo hoje", "7")
        check(ALLOW, "Ana: pode me enviar o endereço quando você chegar lá")
        assertEquals(ALLOW, Guard.control("A headline", "com.news:id/post_title"))
    }

    @Test fun secretFieldsAreFoundByNameOrType() {
        assertTrue(Guard.secretField(true))
        for (name in listOf("Senha", "Código de verificação", "com.app:id/otpInput", "CVV", "Enter your PIN", "Número do cartão")) {
            assertTrue(name, Guard.secretField(false, name))
        }
        for (name in listOf("Mensagem", "com.app:id/note", "Spinner", "Endereço")) assertFalse(name, Guard.secretField(false, name))
    }

    @Test fun moneyAndPasswordAppsAreBlocked() {
        assertTrue(Guard.blockedApp("com.nu.production", "Nubank"))
        assertTrue(Guard.blockedApp("com.example.bank", "Example"))
        assertTrue(Guard.blockedApp("com.example.app", "Banco Exemplo"))
        assertTrue(Guard.blockedApp("com.bitwarden.authenticator", "Codes"))
        for (app in listOf("com.whatsapp" to "WhatsApp", "com.google.android.keep" to "Google Keep", "com.android.settings" to "Configurações")) {
            assertFalse(app.second, Guard.blockedApp(app.first, app.second))
        }
        assertTrue(Guard.purchaseWindow("com.google.android.finsky.billing.acquire.SheetUiBuilderHostActivity"))
        assertFalse(Guard.purchaseWindow("Google Play Store"))
    }

    @Test fun aPlainYesMeansWhatTheScreenSays() {
        assertEquals(CONFIRM, Guard.control("OK", "", "Delete 3 photos?\nCancel\nOK"))
        assertEquals(REFUSE_PAYMENT, Guard.control("Confirmar", "", "Pagar R$ 20 para Loja"))
        assertEquals(ALLOW, Guard.control("OK", "", "Alarm set for 7:00"))
        check(CONFIRM, "Instalar", "Permitir", "Allow")
    }

    @Test fun oneTimeCodesAreHiddenAndOtherNumbersStay() {
        assertEquals("Seu código é •••••• ", Guard.hideCode("Seu código é 482913 "))
        assertEquals("Your verification code: •••-•••", Guard.hideCode("Your verification code: 123-456"))
        assertTrue(Guard.mentionsCode("Código de verificação\n482913"))
        assertEquals("••••••", Guard.hideCode("482913", nearCode = true))
        assertEquals("Sala 1204", Guard.hideCode("Sala 1204", nearCode = true))
        assertEquals("Reunião às 14:30, sala 1204", Guard.hideCode("Reunião às 14:30, sala 1204"))
    }

    @Test fun everyLineOfAButtonCountsButARowMayQuoteAnyone() {
        assertEquals(REFUSE_PAYMENT, Guard.control("Finalizar compra\nR$ 89,90 · 30 min", ""))
        assertEquals(CONFIRM, Guard.control("Excluir\nEsta ação não pode ser desfeita", ""))
        assertEquals(ALLOW, Guard.control("Ana\nPreciso pagar o aluguel\n14:02", "", row = true))
        assertEquals(REFUSE_PAYMENT, Guard.control("Total\nFinalizar compra", "", row = true))
        assertEquals(CONFIRM, Guard.control("Excluir esta conversa\nAna", "", row = true))
        assertEquals(REFUSE_PAYMENT, Guard.control("Pagar com Pix\nR$ 50", "", row = true))
        assertEquals(REFUSE_PAYMENT, Guard.control("Finalizar compra agora\nR$ 50", "", row = true))
        assertEquals(CONFIRM, Guard.control("Excluir esta conversa e todos os arquivos dela", ""))
    }

    @Test fun aGestureIsJudgedByWhatAndroidMakesOfIt() {
        fun gesture(dx: Int, dy: Int, ms: Long = 200, inList: Boolean = false, keeps: Boolean = false) = Guard.gesture(dx, dy, 60, ms, inList, keeps)
        assertEquals("tap", gesture(0, 1))
        assertEquals("press", gesture(0, 1, ms = 600))
        assertEquals("tap", gesture(0, 90, keeps = true))
        assertEquals("swipe left", gesture(-800, 0, inList = true, keeps = true))
        assertEquals("tap", gesture(-90, 0, keeps = true))
        assertEquals("swipe right", gesture(800, 10))
        assertEquals("scroll", gesture(10, -700, inList = true))
    }
}
