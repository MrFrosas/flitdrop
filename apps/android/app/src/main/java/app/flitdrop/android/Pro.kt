package app.flitdrop.android

import android.app.Activity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject

/** Achat de Flitdrop Pro fait par ce compte Google. `pending` : pas encore payé. */
data class Bought(val token: String, val pending: Boolean)

/** Le magasin qui vend Pro. L'app du site n'en a pas (src/site) : seul Google Play vend (src/play). */
interface Shop {
    /** Prix écrit par le magasin, dans la monnaie de la personne ; null : rien à vendre. */
    val price: StateFlow<String?>
    val bought: StateFlow<Bought?>

    /** Relit le prix et les achats. Jamais d'erreur. */
    fun refresh()
    fun buy(activity: Activity)

    /** Demande d'avis du magasin. C'est lui qui décide de la montrer ou non. */
    fun review(activity: Activity) = Unit
}

/** Envois réussis avant chaque demande d'avis. */
private val REVIEW_AT = listOf(3, 30)

/** Où en est l'achat, dans la feuille Pro. */
enum class Step { Offer, Working, Done, Pending, Away, Offline, Later, Refused, Devices }

/**
 * Flitdrop Pro. La limite gratuite vit sur l'ordinateur : c'est donc lui que
 * l'achat débloque. Le téléphone lui confie l'achat Google par le canal chiffré,
 * l'ordinateur le fait vérifier par flitdrop.com. Un achat qui ne débloque aucun
 * ordinateur en 3 jours est remboursé par Google : rien ne se perd.
 */
class Pro(private val app: App, private val shop: Shop?) {
    private val sale = MutableStateFlow(emptySet<String>())
    private val stage = MutableStateFlow(Step.Offer)
    private val turn = Mutex()

    /** Ordinateurs reliés que Pro peut débloquer depuis ce téléphone. */
    val open: StateFlow<Set<String>> = sale.asStateFlow()
    val step: StateFlow<Step> = stage.asStateFlow()
    val price: StateFlow<String?> = shop?.price ?: MutableStateFlow(null)

    /** L'app s'ouvre. */
    fun refresh() { shop?.refresh() }

    /** Un envoi vient de réussir sous les yeux de la personne : avis demandé au
     *  3e, puis une seule autre fois. Rien dans l'app de flitdrop.com. */
    fun sentWell(activity: Activity) {
        if (shop == null) return
        val n = app.prefs.sentWell + 1
        if (n > REVIEW_AT.last()) return
        app.prefs.sentWell = n
        if (n in REVIEW_AT) shop.review(activity)
    }

    /** Demande à l'ordinateur s'il est déjà Pro, et lui confie un achat qui l'attendait. */
    suspend fun look(id: String) {
        if (shop == null) return
        val r = ask(id) ?: return
        if (!note(id, r)) return
        val b = shop.bought.value ?: return
        // un ordinateur déjà débloqué puis sorti de la licence ne se reprend qu'à la main
        if (!b.pending && key(id) !in app.prefs.proGiven) give(id, b)
    }

    /** La feuille s'ouvre. */
    fun begin() { if (stage.value != Step.Working) stage.value = Step.Offer }

    /** Le bouton : achète, ou débloque avec l'achat déjà fait. */
    fun buy(activity: Activity, id: String) {
        val shop = shop ?: return
        val b = shop.bought.value
        when {
            b == null -> { stage.value = Step.Offer; shop.buy(activity) }
            b.pending -> { stage.value = Step.Pending; shop.refresh() }
            else -> app.scope.launch { stage.value = Step.Working; stage.value = give(id, b) }
        }
    }

    /** Le paiement vient d'aboutir, l'ordinateur choisi d'abord. */
    suspend fun paid(id: String, b: Bought) {
        if (b.pending) { stage.value = Step.Pending; return }
        stage.value = Step.Working
        stage.value = give(id, b)
    }

    val bought: StateFlow<Bought?> = shop?.bought ?: MutableStateFlow(null)

    private suspend fun give(id: String, b: Bought): Step = turn.withLock {
        // l'accueil l'a peut-être déjà confié, au même instant
        if (id !in sale.value) return Step.Done
        val r = ask(id, b.token) ?: return Step.Away
        val done = stepOf(r.optString("result"))
        note(id, r)
        if (done == Step.Done) {
            key(id)?.let { app.prefs.proGiven += it }
            // ce que la limite du jour retenait part tout de suite
            app.sender.onAppOpened()
        }
        done
    }

    /** true si Pro est encore à débloquer sur cet ordinateur. */
    private fun note(id: String, r: JSONObject): Boolean {
        val on = r.optBoolean("sale")
        sale.update { if (on) it + id else it - id }
        return on
    }

    private fun key(id: String) = app.computers[id]?.instanceId

    /** null : ordinateur injoignable, ou trop ancien pour connaître Pro sur Android. */
    private suspend fun ask(id: String, purchase: String? = null): JSONObject? = try {
        app.peers[id].call("pro", "/api/phone/pro", JSONObject().apply { if (purchase != null) put("purchase", purchase) }, if (purchase == null) 8 else 30)
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        null
    }

    companion object {
        /** Réponse de l'ordinateur (PlayResult, packages/core/src/license.ts). */
        fun stepOf(result: String): Step = when (result) {
            "unlocked" -> Step.Done
            "pending" -> Step.Pending
            "offline" -> Step.Offline
            "refused" -> Step.Refused
            "devices" -> Step.Devices
            else -> Step.Later
        }
    }
}
