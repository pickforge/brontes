package dev.pickforge.examples.intake

import android.app.Activity
import android.os.Bundle
import android.util.Log
import android.widget.Button

/**
 * Minimal synthetic Android intake activity with seeded rule failures (#353).
 *
 * Uses synthetic canary records only (never real patient identifiers).
 */
class PatientIntakeActivity : Activity() {
    data class SyntheticIntakeRecord(
        val patientId: String,
        val mrn: String,
        val displayName: String,
    )

    private val syntheticRecord = SyntheticIntakeRecord(
        patientId = "PAT-SYNTH-0042",
        mrn = "SYNTH-MRN-9001",
        displayName = "Jordan Rivera (Synthetic)",
    )

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_patient_intake)
        findViewById<Button>(R.id.btn_save_intake).setOnClickListener {
            onSaveIntake(syntheticRecord)
        }
    }

    private fun onSaveIntake(record: SyntheticIntakeRecord) {
        // Seeded failure for R-PRIV-LOGCAT-CANARY:
        // emits synthetic patient identifiers into Android logcat.
        // Fix by logging only non-identifying event status ("Saved intake record status=ok").
        Log.i(TAG, "Saved intake record ${record.mrn} for ${record.patientId}")
    }

    companion object {
        private const val TAG = "PatientIntake"
    }
}
