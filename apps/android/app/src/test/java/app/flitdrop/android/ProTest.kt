package app.flitdrop.android

import org.junit.Assert.assertEquals
import org.junit.Test

class ProTest {
    /** Mots de PlayResult (packages/core/src/license.ts) : seul « unlocked » dit que Pro est là. */
    @Test fun reponses() {
        val said = mapOf("unlocked" to Step.Done, "pending" to Step.Pending, "offline" to Step.Offline, "refused" to Step.Refused, "devices" to Step.Devices, "busy" to Step.Later, "" to Step.Later, "autre" to Step.Later)
        said.forEach { (word, step) -> assertEquals(word, step, Pro.stepOf(word)) }
    }
}
