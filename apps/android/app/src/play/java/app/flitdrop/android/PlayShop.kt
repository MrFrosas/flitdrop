package app.flitdrop.android

import android.app.Activity
import com.android.billingclient.api.BillingClient
import com.android.billingclient.api.BillingClient.BillingResponseCode
import com.android.billingclient.api.BillingClient.ProductType
import com.android.billingclient.api.BillingClientStateListener
import com.android.billingclient.api.BillingFlowParams
import com.android.billingclient.api.BillingResult
import com.android.billingclient.api.PendingPurchasesParams
import com.android.billingclient.api.ProductDetails
import com.android.billingclient.api.Purchase
import com.android.billingclient.api.PurchasesUpdatedListener
import com.android.billingclient.api.QueryProductDetailsParams
import com.android.billingclient.api.QueryPurchasesParams
import com.google.android.play.core.review.ReviewManagerFactory
import kotlinx.coroutines.flow.MutableStateFlow

/**
 * Google Play : un seul produit, payé une fois. L'app ne débloque et n'accuse
 * jamais rien elle-même : c'est le serveur, après avoir vérifié l'achat chez Google.
 */
class PlayShop(app: App) : Shop, PurchasesUpdatedListener {
    override val price = MutableStateFlow<String?>(null)
    override val bought = MutableStateFlow<Bought?>(null)
    @Volatile private var details: ProductDetails? = null
    private var starting = false

    private val client = BillingClient.newBuilder(app)
        .setListener(this)
        .enablePendingPurchases(PendingPurchasesParams.newBuilder().enableOneTimeProducts().build())
        .enableAutoServiceReconnection()
        .build()

    @Synchronized
    override fun refresh() {
        if (client.isReady) return read()
        if (starting) return
        starting = true
        client.startConnection(object : BillingClientStateListener {
            override fun onBillingSetupFinished(result: BillingResult) {
                starting = false
                if (result.responseCode == BillingResponseCode.OK) read()
            }

            override fun onBillingServiceDisconnected() { starting = false }
        })
    }

    private fun read() {
        val product = QueryProductDetailsParams.Product.newBuilder().setProductId(PRODUCT).setProductType(ProductType.INAPP).build()
        client.queryProductDetailsAsync(QueryProductDetailsParams.newBuilder().setProductList(listOf(product)).build()) { r, found ->
            if (r.responseCode != BillingResponseCode.OK) return@queryProductDetailsAsync
            val d = found.productDetailsList.firstOrNull { it.productId == PRODUCT }
            details = d
            price.value = d?.let(::offer)?.formattedPrice
        }
        client.queryPurchasesAsync(QueryPurchasesParams.newBuilder().setProductType(ProductType.INAPP).build()) { r, all ->
            // une panne n'efface pas un achat connu ; une vraie liste, si
            if (r.responseCode == BillingResponseCode.OK) bought.value = mine(all)
        }
    }

    private fun offer(d: ProductDetails) = d.oneTimePurchaseOfferDetailsList?.firstOrNull()

    private fun mine(all: List<Purchase>): Bought? = all.filter { PRODUCT in it.products }.mapNotNull {
        when (it.purchaseState) {
            Purchase.PurchaseState.PURCHASED -> Bought(it.purchaseToken, false)
            Purchase.PurchaseState.PENDING -> Bought(it.purchaseToken, true)
            else -> null
        }
    }.minByOrNull { it.pending }

    override fun buy(activity: Activity) {
        val d = details ?: return refresh()
        val item = BillingFlowParams.ProductDetailsParams.newBuilder().setProductDetails(d).apply { offer(d)?.offerToken?.let(::setOfferToken) }.build()
        client.launchBillingFlow(activity, BillingFlowParams.newBuilder().setProductDetailsParamsList(listOf(item)).build())
    }

    // la fiche d'avis de Google, dans l'app ; un refus ou une panne ne se voit pas
    override fun review(activity: Activity) {
        val reviews = ReviewManagerFactory.create(activity)
        reviews.requestReviewFlow().addOnSuccessListener { if (!activity.isFinishing) reviews.launchReviewFlow(activity, it) }
    }

    override fun onPurchasesUpdated(result: BillingResult, purchases: MutableList<Purchase>?) {
        when (result.responseCode) {
            BillingResponseCode.OK -> mine(purchases.orEmpty())?.let { bought.value = it }
            // acheté sur un autre téléphone : on relit la liste
            BillingResponseCode.ITEM_ALREADY_OWNED -> refresh()
        }
    }

    private companion object { const val PRODUCT = "flitdrop_pro" }
}
