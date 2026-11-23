"""
SIDE Editing Intelligence: Curation Engine (Phase 2A Corrected)
Implements external candidate curation scoring, dynamic weight normalization,
evidence provenance tracking, operation-aware acquisition gates, and diversity-optimized shortlist selection.
"""

import math
from typing import Dict, Any, List, Optional, Tuple
from scripts.intelligence.models import (
    ReferenceItem,
    ScoringDimension,
    CurationEvaluation,
    AcquisitionGates,
)


class CurationScorer:
    """Calculates operational triage priority for external discovery candidates."""

    CONFIGURED_WEIGHTS = {
        "rel": 0.40,
        "learn": 0.30,
        "cost": 0.15,
        "div": 0.15,
    }

    MIN_RELEVANCE_THRESHOLD = 6.0
    MIN_EVIDENCE_COVERAGE = 0.50

    RP_KEYWORDS = [
        "gta rp", "gtarp", "gta 5 rp", "gta v rp", "roleplay", "indopride",
        "kotakita", "alterlife", "eclipse rp", "nopixel", "state rp",
    ]

    TECHNIQUE_KEYWORDS = [
        "cinematic", "montage", "fast cut", "pacing", "color grade",
        "transition", "sound effect", "sfx", "split screen", "cc",
        "smooth", "velocity", "flow", "beat sync", "cut",
    ]

    OFFICIAL_SERVER_INDICATORS = [
        "nopixel official", "indopride official", "alterlife official",
        "official server", "server trailer",
    ]

    def evaluate_candidate(
        self,
        candidate: ReferenceItem,
        active_library_items: Optional[List[Dict[str, Any]]] = None,
        trusted_channel_verification: Optional[Dict[str, Any]] = None,
    ) -> CurationEvaluation:
        # Enforce strict boundary: internal references must never enter external scoring
        if candidate.collection_type == "internal" or candidate.reference_id.startswith("INT-"):
            raise ValueError(
                f"Internal reference {candidate.reference_id} must not enter external candidate scoring pipeline."
            )

        active_items = active_library_items or []

        # 1. Relevance: Candidate-owned metadata only; discovery_query is excluded
        rel_dim = self._evaluate_relevance(candidate, trusted_channel_verification=trusted_channel_verification)

        # 2. Learning potential: Metadata-inferred hypothesis
        learn_dim = self._evaluate_learning_potential(candidate)

        # 3. Computational thrift: Downstream bounded inspection cost estimate
        cost_dim = self._evaluate_computational_cost(candidate)

        # 4. Technique diversity: Catalog-derived or hypothesis
        div_dim = self._evaluate_diversity(candidate, active_items)

        dimensions: Dict[str, ScoringDimension] = {
            "rel": rel_dim,
            "learn": learn_dim,
            "cost": cost_dim,
            "div": div_dim,
        }

        # Calculate evidence coverage across dimensions with valid evidence
        available_keys = [k for k, dim in dimensions.items() if dim.raw_score is not None]
        evidence_coverage = sum(self.CONFIGURED_WEIGHTS[k] for k in available_keys)
        evidence_coverage = round(evidence_coverage, 2)

        # Calculate creator redundancy penalty
        redundancy_penalty = self._calculate_redundancy_penalty(candidate.creator_name, active_items)

        # Gating and status determination
        s_rel = rel_dim.raw_score
        exclusion_reason: Optional[str] = None
        status: str
        tier: Optional[int] = None
        composite_score: Optional[float] = None
        is_complete = False

        if s_rel is None:
            status = "INSUFFICIENT_EVIDENCE"
            exclusion_reason = "Relevance evidence missing or unparseable in candidate metadata"
        elif s_rel < self.MIN_RELEVANCE_THRESHOLD:
            status = "INSUFFICIENT_EVIDENCE"
            exclusion_reason = f"Candidate relevance ({s_rel:.1f}) is below minimum threshold ({self.MIN_RELEVANCE_THRESHOLD:.1f})"
        elif evidence_coverage < self.MIN_EVIDENCE_COVERAGE:
            status = "INSUFFICIENT_EVIDENCE"
            exclusion_reason = f"Evidence coverage ({evidence_coverage:.2f}) is below minimum threshold ({self.MIN_EVIDENCE_COVERAGE:.2f})"
        elif math.isclose(evidence_coverage, 1.00, abs_tol=1e-4):
            status = "FULL_COVERAGE"
            is_complete = True
            tier = 1
            raw_sum = sum(self.CONFIGURED_WEIGHTS[k] * dimensions[k].raw_score for k in available_keys)
            composite_score = round(raw_sum * (1.0 - redundancy_penalty), 2)
            for k in available_keys:
                dimensions[k].normalized_weight = self.CONFIGURED_WEIGHTS[k]
        else:
            status = "PROVISIONAL"
            tier = 2
            # Dynamic weight normalization over available dimensions
            for k in available_keys:
                dimensions[k].normalized_weight = round(self.CONFIGURED_WEIGHTS[k] / evidence_coverage, 4)
            raw_sum = sum(dimensions[k].normalized_weight * dimensions[k].raw_score for k in available_keys)
            composite_score = round(raw_sum * (1.0 - redundancy_penalty), 2)

        return CurationEvaluation(
            status=status,
            is_complete=is_complete,
            curation_priority_score=composite_score,
            evidence_coverage=evidence_coverage,
            tier=tier,
            redundancy_penalty=redundancy_penalty,
            epistemic_level="METADATA_TRIAGE",
            is_empirical_editing_quality=False,
            scoring_dimensions={k: dim.__dict__ for k, dim in dimensions.items()},
            exclusion_reason=exclusion_reason,
        )

    def _evaluate_relevance(
        self,
        candidate: ReferenceItem,
        trusted_channel_verification: Optional[Dict[str, Any]] = None,
    ) -> ScoringDimension:
        # Candidate-owned metadata only; discovery_query and query_family are excluded
        title = (candidate.title or "").lower().strip()
        desc = (getattr(candidate, "description", None) or "").lower().strip()
        caption = (getattr(candidate, "caption", None) or "").lower().strip()
        tags = [t.lower().strip() for t in (candidate.tags or [])]
        corpus = f"{title} {desc} {caption} {' '.join(tags)}".strip()

        if not corpus:
            return ScoringDimension(
                name="rel",
                raw_score=None,
                configured_weight=self.CONFIGURED_WEIGHTS["rel"],
                normalized_weight=None,
                epistemic_state="UNKNOWN",
                provenance=None,
                rationale="Candidate title, description, caption, and tags are empty or missing",
            )

        # Official server verification requires attributable metadata from a trusted authority, not candidate claims
        # Candidate-owned fields cannot self-verify; verification must be injected by an authorized adapter
        ch_meta = trusted_channel_verification or {}
        has_server_indicator = any(indicator in corpus for indicator in self.OFFICIAL_SERVER_INDICATORS)

        # Candidate tags, titles, captions, descriptions, or unverified claims never establish score 10
        # Verification requires explicit verification state, trusted verifier provenance, and affirmative official status
        trusted_verifiers = {"platform_api_adapter", "trusted_authority", "official_partner_manifest"}
        verifier = ch_meta.get("verification_source") or ch_meta.get("verifier")
        verification_state = ch_meta.get("verification_state")

        is_verified_channel = (
            has_server_indicator
            and verification_state == "VERIFIED"
            and verifier in trusted_verifiers
            and ch_meta.get("verified_official_server") is True
        )

        if is_verified_channel:
            return ScoringDimension(
                name="rel",
                raw_score=10.0,
                configured_weight=self.CONFIGURED_WEIGHTS["rel"],
                normalized_weight=None,
                epistemic_state="METADATA_INFERRED",
                provenance=f"trusted_channel_metadata:{verifier}",
                rationale="Attributable official GTA V RP server association verified by trusted authority",
            )

        rp_matches = sum(1 for kw in self.RP_KEYWORDS if kw in corpus)
        if rp_matches >= 2:
            return ScoringDimension(
                name="rel",
                raw_score=9.0,
                configured_weight=self.CONFIGURED_WEIGHTS["rel"],
                normalized_weight=None,
                epistemic_state="METADATA_INFERRED",
                provenance="candidate_metadata",
                rationale=f"Strong GTA V RP topic alignment ({rp_matches} RP keyword matches in candidate metadata)",
            )
        elif rp_matches == 1:
            return ScoringDimension(
                name="rel",
                raw_score=7.5,
                configured_weight=self.CONFIGURED_WEIGHTS["rel"],
                normalized_weight=None,
                epistemic_state="METADATA_INFERRED",
                provenance="candidate_metadata",
                rationale="Direct GTA V RP keyword match in candidate metadata",
            )
        elif "gta" in corpus and any(term in corpus for term in ["police", "chase", "fivem", "character", "heist", "story"]):
            return ScoringDimension(
                name="rel",
                raw_score=6.0,
                configured_weight=self.CONFIGURED_WEIGHTS["rel"],
                normalized_weight=None,
                epistemic_state="METADATA_INFERRED",
                provenance="candidate_metadata",
                rationale="General GTA V context with probable roleplay narrative indicators",
            )
        elif "gta" in corpus:
            return ScoringDimension(
                name="rel",
                raw_score=4.0,
                configured_weight=self.CONFIGURED_WEIGHTS["rel"],
                normalized_weight=None,
                epistemic_state="METADATA_INFERRED",
                provenance="candidate_metadata",
                rationale="Peripheral gameplay content lacking verified roleplay context",
            )
        else:
            return ScoringDimension(
                name="rel",
                raw_score=None,
                configured_weight=self.CONFIGURED_WEIGHTS["rel"],
                normalized_weight=None,
                epistemic_state="UNKNOWN",
                provenance=None,
                rationale="No attributable GTA V or roleplay keywords in candidate metadata",
            )

    def _evaluate_learning_potential(self, candidate: ReferenceItem) -> ScoringDimension:
        title = (candidate.title or "").lower().strip()
        desc = (getattr(candidate, "description", None) or "").lower().strip()
        caption = (getattr(candidate, "caption", None) or "").lower().strip()
        tags = [t.lower().strip() for t in (candidate.tags or [])]
        corpus = f"{title} {desc} {caption} {' '.join(tags)}".strip()

        if not corpus:
            return ScoringDimension(
                name="learn",
                raw_score=None,
                configured_weight=self.CONFIGURED_WEIGHTS["learn"],
                normalized_weight=None,
                epistemic_state="UNKNOWN",
                provenance=None,
                rationale="Candidate metadata missing; potential learning value unknown",
            )

        tech_matches = sum(1 for kw in self.TECHNIQUE_KEYWORDS if kw in corpus)
        if tech_matches >= 2:
            return ScoringDimension(
                name="learn",
                raw_score=8.0,
                configured_weight=self.CONFIGURED_WEIGHTS["learn"],
                normalized_weight=None,
                epistemic_state="HYPOTHESIS",
                provenance="candidate_metadata",
                rationale=f"Multiple editing technique keywords present ({tech_matches} matches)",
            )
        elif tech_matches == 1:
            return ScoringDimension(
                name="learn",
                raw_score=6.5,
                configured_weight=self.CONFIGURED_WEIGHTS["learn"],
                normalized_weight=None,
                epistemic_state="HYPOTHESIS",
                provenance="candidate_metadata",
                rationale="Single editing technique keyword present in candidate metadata",
            )
        elif tags or desc:
            return ScoringDimension(
                name="learn",
                raw_score=5.0,
                configured_weight=self.CONFIGURED_WEIGHTS["learn"],
                normalized_weight=None,
                epistemic_state="HYPOTHESIS",
                provenance="candidate_metadata",
                rationale="Candidate has metadata but lacks explicit technique keywords",
            )
        else:
            return ScoringDimension(
                name="learn",
                raw_score=None,
                configured_weight=self.CONFIGURED_WEIGHTS["learn"],
                normalized_weight=None,
                epistemic_state="UNKNOWN",
                provenance=None,
                rationale="No technique indicators or detailed tags available",
            )

    def _evaluate_computational_cost(self, candidate: ReferenceItem) -> ScoringDimension:
        # Multi-source duration observations and conflict checking
        observations = getattr(candidate, "duration_observations", []) or []
        valid_obs: List[Tuple[str, float]] = []
        invalid_obs: List[Tuple[str, Any]] = []
        missing_obs: List[str] = []

        for obs in observations:
            source = obs.get("source", "unknown")
            val = obs.get("normalized_sec")
            if val is None:
                val = obs.get("duration_sec")
            if val is None:
                val = obs.get("raw_value")

            if val is None:
                missing_obs.append(source)
                continue

            # Reject booleans explicitly before numeric conversion
            if isinstance(val, bool):
                invalid_obs.append((source, val))
                continue

            if isinstance(val, (int, float)) and not math.isnan(val) and not math.isinf(val) and val > 0.0:
                valid_obs.append((source, float(val)))
            else:
                invalid_obs.append((source, val))

        # Missing observation with insufficient sources cannot confirm duration concordance
        if missing_obs and len(valid_obs) < 2:
            return ScoringDimension(
                name="cost",
                raw_score=None,
                configured_weight=self.CONFIGURED_WEIGHTS["cost"],
                normalized_weight=None,
                epistemic_state="UNKNOWN",
                provenance="multi_source_duration",
                rationale=f"Insufficient source evidence: observation missing from {', '.join(missing_obs)}",
            )

        exclusion_note = ""
        if invalid_obs:
            exclusion_note = f" (invalid observations excluded from {', '.join(s for s, _ in invalid_obs)})"

        if len(valid_obs) >= 2:
            vals = [v for _, v in valid_obs]
            spread = max(vals) - min(vals)
            rel_diff = spread / max(vals)
            # Conflict tolerance: spread > 2.0s and rel_diff > 2%, or absolute spread > 10.0s
            is_conflict = (spread > 2.0 and rel_diff > 0.02) or spread > 10.0
            if is_conflict:
                return ScoringDimension(
                    name="cost",
                    raw_score=None,
                    configured_weight=self.CONFIGURED_WEIGHTS["cost"],
                    normalized_weight=None,
                    epistemic_state="UNKNOWN",
                    provenance="multi_source_duration",
                    rationale=f"Conflicting duration observations detected (spread {spread:.1f}s, rel_diff {rel_diff:.2%}){exclusion_note}",
                )
            dur = sum(vals) / len(vals)
            provenance = "multi_source_duration_consistent"
        elif len(valid_obs) == 1:
            dur = valid_obs[0][1]
            provenance = f"duration_{valid_obs[0][0]}"
        else:
            # Fall back to scalar duration_sec
            dur = candidate.duration_sec
            provenance = "candidate_duration"

        # Explicitly reject boolean values before numeric checks
        if isinstance(dur, bool):
            return ScoringDimension(
                name="cost",
                raw_score=None,
                configured_weight=self.CONFIGURED_WEIGHTS["cost"],
                normalized_weight=None,
                epistemic_state="UNKNOWN",
                provenance=None,
                rationale="Boolean value rejected as invalid duration",
            )

        if dur is None or not isinstance(dur, (int, float)):
            return ScoringDimension(
                name="cost",
                raw_score=None,
                configured_weight=self.CONFIGURED_WEIGHTS["cost"],
                normalized_weight=None,
                epistemic_state="UNKNOWN",
                provenance=None,
                rationale="Duration unavailable in candidate metadata",
            )

        if math.isnan(dur) or math.isinf(dur) or dur <= 0.0:
            return ScoringDimension(
                name="cost",
                raw_score=None,
                configured_weight=self.CONFIGURED_WEIGHTS["cost"],
                normalized_weight=None,
                epistemic_state="UNKNOWN",
                provenance=None,
                rationale=f"Invalid or non-positive duration value ({dur})",
            )

        if dur <= 90.0:
            score = 10.0
            rationale = f"Target short clip: {dur:.1f}s (single-pass inspectable)"
        elif dur <= 180.0:
            score = 8.0
            rationale = f"Moderate duration: {dur:.1f}s (single-pass inspectable)"
        elif dur <= 600.0:
            score = 5.0
            rationale = f"Extended clip: {dur:.1f}s (bounded 3-window sampling required)"
        else:
            score = 2.0
            rationale = f"Long-form VOD: {dur:.1f}s (sparse multi-window sampling required)"

        return ScoringDimension(
            name="cost",
            raw_score=score,
            configured_weight=self.CONFIGURED_WEIGHTS["cost"],
            normalized_weight=None,
            epistemic_state="METADATA_INFERRED",
            provenance=provenance,
            rationale=f"{rationale}{exclusion_note}",
        )

    def _evaluate_diversity(
        self,
        candidate: ReferenceItem,
        active_library_items: List[Dict[str, Any]],
    ) -> ScoringDimension:
        if not active_library_items:
            return ScoringDimension(
                name="div",
                raw_score=None,
                configured_weight=self.CONFIGURED_WEIGHTS["div"],
                normalized_weight=None,
                epistemic_state="UNKNOWN",
                provenance=None,
                rationale="Technique catalog currently empty (cold start)",
            )

        candidate_tags = set(t.lower().strip() for t in (candidate.tags or []))
        if not candidate_tags:
            return ScoringDimension(
                name="div",
                raw_score=None,
                configured_weight=self.CONFIGURED_WEIGHTS["div"],
                normalized_weight=None,
                epistemic_state="UNKNOWN",
                provenance=None,
                rationale="Candidate lacks tags for diversity evaluation",
            )

        existing_tags = set()
        for item in active_library_items:
            for t in item.get("tags", []):
                existing_tags.add(t.lower().strip())

        new_tags = candidate_tags - existing_tags
        if new_tags:
            return ScoringDimension(
                name="div",
                raw_score=7.5,
                configured_weight=self.CONFIGURED_WEIGHTS["div"],
                normalized_weight=None,
                epistemic_state="HYPOTHESIS",
                provenance="reference_library_index",
                rationale=f"Candidate introduces new technique or content tags: {sorted(list(new_tags))[:3]}",
            )
        else:
            return ScoringDimension(
                name="div",
                raw_score=5.0,
                configured_weight=self.CONFIGURED_WEIGHTS["div"],
                normalized_weight=None,
                epistemic_state="HYPOTHESIS",
                provenance="reference_library_index",
                rationale="Candidate tags overlap with existing catalog representation",
            )

    def _calculate_redundancy_penalty(
        self,
        creator_name: Optional[str],
        active_library_items: List[Dict[str, Any]],
    ) -> float:
        if not creator_name or creator_name.lower() == "unknown creator":
            return 0.0

        target = creator_name.lower().strip()
        count = sum(
            1 for item in active_library_items
            if (item.get("creator_name") or "").lower().strip() == target
        )

        if count == 0:
            return 0.0
        elif count == 1:
            return 0.20
        else:
            return 0.40


class AcquisitionGateEvaluator:
    """Evaluates the three independent gates governing media stream acquisition."""

    OPERATIONS = [
        "METADATA_INSPECTION",
        "AUDIOVISUAL_ANALYSIS",
        "CONTENT_ADAPTATION",
        "COMMERCIAL_DISTRIBUTION",
    ]

    def evaluate_gates(
        self,
        candidate: ReferenceItem,
        license_hint: Optional[str] = None,
        platform_api_authorized: bool = False,
        intended_operation: str = "AUDIOVISUAL_ANALYSIS",
        stream_endpoint_verified: bool = False,
        transport_verification: Optional[Dict[str, Any]] = None,
    ) -> AcquisitionGates:
        # Gate 1: Technical Accessibility
        url = candidate.canonical_url or candidate.original_url or ""
        platform = (candidate.platform or "").lower()

        # Attributable transport verification check
        # A file extension or bare boolean does not establish stream accessibility
        trusted_transport_verifiers = {
            "authorized_transport_verifier",
            "platform_stream_adapter",
            "local_filesystem_verifier",
        }
        # Candidate-owned fields cannot self-verify transport; evidence must come from trusted runtime context
        t_ver = transport_verification or {}
        verifier = t_ver.get("verifier")
        ver_status = t_ver.get("status") or t_ver.get("result")
        has_trusted_transport_evidence = (
            verifier in trusted_transport_verifiers
            and ver_status in ["STREAM_VERIFIED", "ACCESSIBLE", "VERIFIED"]
        )

        transport_verifier_name = None
        transport_ver_ts = None

        if not url.startswith(("http://", "https://", "local://")):
            tech_status = "RESTRICTED"
            tech_rationale = "URL malformed or unresolvable protocol"
        elif has_trusted_transport_evidence:
            tech_status = "STREAM_VERIFIED"
            transport_verifier_name = verifier
            transport_ver_ts = t_ver.get("timestamp")
            tech_rationale = f"Direct media stream verified by trusted authority ({verifier})"
        elif stream_endpoint_verified and not has_trusted_transport_evidence:
            # Raw unverified boolean rejected without attributable evidence
            if platform in ["youtube", "youtube_shorts", "tiktok"]:
                tech_status = "PAGE_ONLY"
                tech_rationale = f"Public platform ({platform}) watch page resolvable; unverified stream boolean rejected"
            else:
                tech_status = "UNKNOWN"
                tech_rationale = "Untrusted stream verification boolean rejected; requires attributable transport evidence"
        elif platform in ["youtube", "youtube_shorts", "tiktok"]:
            tech_status = "PAGE_ONLY"
            tech_rationale = f"Public platform ({platform}) watch page resolvable; direct media stream unextracted"
        elif url.lower().endswith((".mp4", ".m3u8", ".mpd")):
            tech_status = "UNKNOWN"
            ext = url.split("?")[0].split(".")[-1]
            tech_rationale = f"Direct media format indicated by URL suffix ({ext}), but stream accessibility unverified"
        else:
            tech_status = "UNKNOWN"
            tech_rationale = "Platform transport method unverified"

        # Gate 2: Rights and Permission by Intended Operation
        # Technique extraction for benchmarking is observation, not adaptation.
        raw_lic = (license_hint or "").lower().strip()
        if not raw_lic and candidate.tags:
            for t in candidate.tags:
                if any(k in t.lower() for k in ["cc-by", "cc0", "creative_commons"]):
                    raw_lic = t.lower()
                    break

        requires_attribution = False
        sharealike_obligations = False

        if raw_lic in ["cc0", "public domain"]:
            op_perms = {op: True for op in self.OPERATIONS}
            lic_type = "cc0"
        elif raw_lic in ["cc-by", "cc by", "creative commons attribution"]:
            op_perms = {op: True for op in self.OPERATIONS}
            requires_attribution = True
            lic_type = "cc-by"
        elif raw_lic in ["cc-by-sa", "cc by-sa"]:
            # Technique benchmarking (observation) is permitted
            # Adaptation or commercial remixing triggers ShareAlike viral copyleft
            op_perms = {
                "METADATA_INSPECTION": True,
                "AUDIOVISUAL_ANALYSIS": True,
                "CONTENT_ADAPTATION": False,
                "COMMERCIAL_DISTRIBUTION": False,
            }
            requires_attribution = True
            sharealike_obligations = True
            lic_type = "cc-by-sa"
        elif raw_lic in ["cc-by-nc", "cc by-nc"]:
            # Permitted for non-commercial analysis/adaptation; prohibited for commercial distribution
            op_perms = {
                "METADATA_INSPECTION": True,
                "AUDIOVISUAL_ANALYSIS": True,
                "CONTENT_ADAPTATION": True,
                "COMMERCIAL_DISTRIBUTION": False,
            }
            requires_attribution = True
            lic_type = "cc-by-nc"
        elif raw_lic in ["cc-by-nc-sa", "cc by-nc-sa"]:
            op_perms = {
                "METADATA_INSPECTION": True,
                "AUDIOVISUAL_ANALYSIS": True,
                "CONTENT_ADAPTATION": False,
                "COMMERCIAL_DISTRIBUTION": False,
            }
            requires_attribution = True
            sharealike_obligations = True
            lic_type = "cc-by-nc-sa"
        elif raw_lic in ["cc-by-nd", "cc by-nd", "cc-by-nc-nd", "cc by-nc-nd"]:
            # NoDerivatives prohibits content adaptation/remixing
            op_perms = {
                "METADATA_INSPECTION": True,
                "AUDIOVISUAL_ANALYSIS": True,
                "CONTENT_ADAPTATION": False,
                "COMMERCIAL_DISTRIBUTION": False,
            }
            requires_attribution = True
            lic_type = "cc-by-nd"
        elif raw_lic in ["standard youtube license", "all rights reserved", "proprietary"]:
            op_perms = {
                "METADATA_INSPECTION": True,
                "AUDIOVISUAL_ANALYSIS": False,
                "CONTENT_ADAPTATION": False,
                "COMMERCIAL_DISTRIBUTION": False,
            }
            lic_type = "standard_copyright"
        elif raw_lic:
            # Unrecognized license string
            op_perms = {
                "METADATA_INSPECTION": True,
                "AUDIOVISUAL_ANALYSIS": False,
                "CONTENT_ADAPTATION": False,
                "COMMERCIAL_DISTRIBUTION": False,
            }
            lic_type = raw_lic
        else:
            # Unstated or missing license
            op_perms = {
                "METADATA_INSPECTION": True,
                "AUDIOVISUAL_ANALYSIS": False,
                "CONTENT_ADAPTATION": False,
                "COMMERCIAL_DISTRIBUTION": False,
            }
            lic_type = None

        # Determine rights status for intended operation without inferring fair use
        known_licenses = [
            "cc0", "public domain", "cc-by", "cc by", "creative commons attribution",
            "cc-by-sa", "cc by-sa", "cc-by-nc", "cc by-nc", "cc-by-nc-sa", "cc by-nc-sa",
            "cc-by-nd", "cc by-nd", "cc-by-nc-nd", "cc by-nc-nd",
            "standard youtube license", "all rights reserved", "proprietary",
        ]

        if raw_lic and raw_lic not in known_licenses:
            rights_status = "UNKNOWN"
            rights_rationale = f"Unrecognized license variant ({raw_lic}); requires human legal review"
        elif op_perms.get(intended_operation, False):
            rights_status = "ELIGIBLE"
            rights_rationale = f"Operation {intended_operation} permitted under license: {lic_type or 'public domain'}"
        elif lic_type is None:
            rights_status = "RESTRICTED"
            rights_rationale = f"Standard copyright asserted; no machine-verifiable license for {intended_operation}"
        else:
            rights_status = "RESTRICTED"
            rights_rationale = f"Operation {intended_operation} restricted under {lic_type} license terms"

        # Gate 3: Platform Terms Compliance
        if platform_api_authorized:
            terms_status = "ELIGIBLE"
            terms_rationale = "Platform media access authorized via authenticated developer agreement"
        elif platform in ["youtube", "youtube_shorts", "tiktok"]:
            terms_status = "RESTRICTED"
            terms_rationale = f"Automated stream extraction restricted under standard {platform} terms of service"
        else:
            terms_status = "UNKNOWN"
            terms_rationale = "Platform terms of service unverified"

        # Media acquisition requires verified stream endpoint, eligible rights, and compliant terms
        if intended_operation == "METADATA_INSPECTION":
            overall_auth = (tech_status in ["PAGE_ONLY", "STREAM_VERIFIED"] and rights_status == "ELIGIBLE" and terms_status in ["ELIGIBLE", "RESTRICTED"])
        else:
            overall_auth = (tech_status == "STREAM_VERIFIED" and rights_status == "ELIGIBLE" and terms_status == "ELIGIBLE")

        return AcquisitionGates(
            technical_access_status=tech_status,
            technical_access_rationale=tech_rationale,
            rights_and_permission_status=rights_status,
            rights_and_permission_rationale=rights_rationale,
            license_type=lic_type,
            platform_terms_compliance_status=terms_status,
            platform_terms_compliance_rationale=terms_rationale,
            overall_acquisition_authorized=overall_auth,
            intended_operation=intended_operation,
            operation_permissions=op_perms,
            requires_attribution=requires_attribution,
            sharealike_obligations=sharealike_obligations,
            transport_verifier=transport_verifier_name,
            transport_verification_timestamp=transport_ver_ts,
        )


class ShortlistSelector:
    """Selects a bounded curated shortlist enforcing creator limits and diversity."""

    def __init__(self, max_shortlist: int = 5, target_min: int = 3, max_per_creator: int = 2):
        self.max_shortlist = max_shortlist
        self.target_min = target_min
        self.max_per_creator = max_per_creator

    def select_shortlist(
        self,
        candidates: List[ReferenceItem],
    ) -> Dict[str, Any]:
        eligible: List[Tuple[ReferenceItem, CurationEvaluation]] = []
        excluded: List[Dict[str, Any]] = []
        seen_canonical_urls = set()

        for cand in candidates:
            eval_res = cand.curation_evaluation
            if eval_res is None or eval_res.status == "INSUFFICIENT_EVIDENCE" or eval_res.curation_priority_score is None:
                excluded.append({
                    "reference_id": cand.reference_id,
                    "title": cand.title,
                    "reason": (eval_res and eval_res.exclusion_reason) or "Evaluation missing or insufficient evidence",
                })
                continue

            canon = cand.canonical_url or cand.original_url
            if canon in seen_canonical_urls:
                excluded.append({
                    "reference_id": cand.reference_id,
                    "title": cand.title,
                    "reason": "Duplicate canonical URL",
                })
                continue
            seen_canonical_urls.add(canon)

            eligible.append((cand, eval_res))

        # Partition into Tier 1 (FULL_COVERAGE) and Tier 2 (PROVISIONAL)
        tier1 = [pair for pair in eligible if pair[1].tier == 1]
        tier2 = [pair for pair in eligible if pair[1].tier == 2]

        # Deterministic ordering: higher score, higher coverage, then lexicographical reference_id
        tier1.sort(
            key=lambda x: (
                -(x[1].curation_priority_score or 0.0),
                -(x[1].evidence_coverage or 0.0),
                x[0].reference_id,
            )
        )
        tier2.sort(
            key=lambda x: (
                -(x[1].curation_priority_score or 0.0),
                -(x[1].evidence_coverage or 0.0),
                x[0].reference_id,
            )
        )

        selected: List[Dict[str, Any]] = []
        selected_ids = set()
        creator_counts: Dict[str, int] = {}
        selected_query_families = set()

        # Check total distinct query families available across eligible pool
        all_eligible_families = set(
            (c.query_family or "default_family") for c, _ in eligible
        )
        has_multi_family_available = len(all_eligible_families) >= 2

        def try_select(cand: ReferenceItem, eval_res: CurationEvaluation, reason_note: str) -> bool:
            if cand.reference_id in selected_ids:
                return False
            if len(selected) >= self.max_shortlist:
                return False
            creator = (cand.creator_name or "Unknown Creator").strip().lower()
            if creator_counts.get(creator, 0) >= self.max_per_creator:
                return False

            creator_counts[creator] = creator_counts.get(creator, 0) + 1
            q_fam = cand.query_family or "default_family"
            selected_query_families.add(q_fam)
            selected_ids.add(cand.reference_id)

            selected.append({
                "selection_rank": len(selected) + 1,
                "reference_id": cand.reference_id,
                "canonical_url": cand.canonical_url,
                "title": cand.title,
                "creator_name": cand.creator_name,
                "query_family": q_fam,
                "tier": eval_res.tier,
                "status": eval_res.status,
                "curation_priority_score": eval_res.curation_priority_score,
                "evidence_coverage": eval_res.evidence_coverage,
                "selection_reason": reason_note,
            })
            return True

        # Select candidates in priority order with active query-family diversity
        for tier_pool in [tier1, tier2]:
            if not tier_pool or len(selected) >= self.max_shortlist:
                continue

            # Identify distinct families present in this tier pool
            tier_families = []
            seen_fams = set()
            for cand, _ in tier_pool:
                qf = cand.query_family or "default_family"
                if qf not in seen_fams:
                    seen_fams.add(qf)
                    tier_families.append(qf)

            # Pass A: If multiple query families exist, ensure representation for unrepresented families
            if has_multi_family_available:
                for qf in tier_families:
                    if len(selected) >= self.max_shortlist:
                        break
                    if qf not in selected_query_families:
                        for cand, eval_res in tier_pool:
                            if (cand.query_family or "default_family") == qf:
                                if try_select(cand, eval_res, f"Tier {eval_res.tier} candidate selected for query-family representation ({qf})"):
                                    break

            # Pass B: Fill remaining capacity within this tier in score priority order
            for cand, eval_res in tier_pool:
                if len(selected) >= self.max_shortlist:
                    break
                try_select(cand, eval_res, f"Tier {eval_res.tier} candidate selected by priority score ({eval_res.curation_priority_score:.2f})")

        # Log any candidates that were eligible but not selected
        for cand, eval_res in tier1 + tier2:
            if cand.reference_id not in selected_ids:
                creator = (cand.creator_name or "Unknown Creator").strip().lower()
                if creator_counts.get(creator, 0) >= self.max_per_creator:
                    reason = f"Creator quota exceeded (max {self.max_per_creator} per creator)"
                else:
                    reason = f"Shortlist quota reached ({self.max_shortlist})"
                excluded.append({
                    "reference_id": cand.reference_id,
                    "title": cand.title,
                    "reason": reason,
                })

        return {
            "selected_candidates": selected,
            "excluded_candidates": excluded,
            "summary": {
                "total_evaluated": len(candidates),
                "total_eligible": len(eligible),
                "shortlist_count": len(selected),
                "tier1_selected_count": sum(1 for s in selected if s["tier"] == 1),
                "tier2_selected_count": sum(1 for s in selected if s["tier"] == 2),
                "distinct_creators_count": len(creator_counts),
                "distinct_query_families_count": len(selected_query_families),
            },
        }
