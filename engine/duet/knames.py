"""Kernel names Duet Core 2 loads from kernels.cu (NVRTC name expressions)."""
QT = (0, 1, 30, 8, 12, 13, 14)       # types the fp32-activation kernels take
QQ = (8, 12, 13, 14, 23)             # types the q8-activation (dp4a) kernels take (23 = IQ4_XS)

NAMES = (
    [f"k_mv<{t}>" for t in QT] + [f"k_mvb<{t}>" for t in QT] + [f"k_mvpp<{t}>" for t in QT] + [f"k_row_dev<{t}>" for t in QT + (20, 23)]
    + [f"k_mmvq<{t}>" for t in QQ] + [f"k_mmvq_gu<{t}>" for t in QQ] + [f"k_mmvq_down<{t}>" for t in QQ]
    + [f"k_mvpp_t<{t}>" for t in QT]
    + [f"k_mmvq_n<{t}, {r}>" for t in QQ for r in (1, 2, 3, 4, 5, 6, 7, 8)] + ["k_hist_win", "k_hist_at", "k_delta_p<128>", "k_gnorm", "k_moe_route", "k_attn_merge"] + [f"k_attn_gs<256, {g}, 256>" for g in (2, 4, 6, 8)]
    + [f"k_mvn_f32<{r}>" for r in (1, 2, 3, 4, 5, 6, 7, 8)]
    + [f"k_mmvq_t<{t}>" for t in QQ] + ["k_mmq<8>", "k_mmq<12>", "k_mmq<13>", "k_mmq<14>", "k_mmq_g<8>", "k_mmq_g<12>", "k_mmq_g<13>", "k_mmq_g<14>"] + [f"k_grp_gu<{t}>" for t in QQ] + [f"k_grp_down<{t}>" for t in QQ]
    + ["k_group", "k_combine_rows", "k_add_sig", "k_rope_rows", "k_conv_seq", "k_delta_seq<128>", ] + [f"k_attn_pf<256, {g}, 4, 32>" for g in (2, 4, 6, 8)] + ["k_mvf_t", "k_router_rows", "k_add_bias"]
    + [f"k_embed_rows<{t}>" for t in QT]
    + ["k_pair_add_t", "k_delta_r<128>", "k_delta", "k_router", "k_rms", "k_rope_neox", "k_split_qg", "k_store_kv", "k_attn", "k_sigmul",
       "k_ablate", "k_add", "k_silu_mul", "k_conv", "k_pair_add", "k_cat2", "k_moe_finish", "k_quant_q8", "k_route_t",
       "k_route_pairs_t", "k_rep", "k_hist_put", "k_argmax1", "k_argmax2", "k_topk_blocks", "k_copy_f", "k_sleep"]
)
NAMES += ["k_rms_g", "k_hc_fill", "k_silu_div", "k_hc_mix", "k_hc_inject", "k_ple_gather", "k_ple_gate", "k_ple_conv", "k_gnorm_sig"]   # Qwen4 (qwen4exp)
NAMES += [f"k_hc_down<{t}>" for t in QT] + [f"k_hc_upmix<{t}>" for t in QT]   # Qwen4 fused hyper-connections
NAMES += ["k_rms_gr", "k_hc_inject_r"] + [f"k_hc_down_r<{t}>" for t in QT] + [f"k_hc_upmix_r<{t}>" for t in QT]   # Qwen4 rows
NAMES += ["k_hc_inject_rms", "k_qk_prep"] + [f"k_hc_upmix_rq<{t}>" for t in QT]   # Qwen4 launch fusions
NAMES += [f"k_hc_down_r2<{t}>" for t in QT]
NAMES += [f"k_hc_down_rm<{t}>" for t in QT] + [f"k_hc_upmix_rqm<{t}>" for t in QT]
NAMES += ["k_silu_mul_sg"]
NAMES += ["k_hc_mean"]
NAMES += [f"k_attn_tc<{g}>" for g in (2, 4, 6, 8)]   # tensor-core prompt attention (sm_80+)
NAMES += ["k_argmax2d"]   # a draft is always a valid token
NAMES += ["k_rms_q8"]   # fused RMS norm + q8 (decode)
# a verify window's rows together (dcore.py _layer_rows)
NAMES += ["k_rms_q8_rows", "k_win_qkv", "k_attn_win_merge", "k_conv_win", "k_delta_win<128>", "k_gnorm_q8"]
NAMES += [f"k_attn_win<256, {g}, {c}, {r}>" for g in (2, 4, 6, 8) for c in (64, 256) for r in (1, 2)]
NAMES += [f"k_mmvq_two<{t}, {r}>" for t in QQ for r in (1, 2, 3, 4)] + [f"k_mvn_route<{r}>" for r in (1, 2, 3, 4)]
NAMES += ["k_draft_in", "k_argmax2m", "k_gather_rows", "k_topk_rows"]   # spec.py
# fast weight readers for windows of 1 to 4 rows (kernels.cu, "fast weight readers")
FW_DOWN = ((12, 12), (13, 13), (14, 14), (13, 14), (12, 14))      # types of the experts' down and the shared expert's
NAMES += [f"k_fw_set<{r}>" for r in (1, 2, 3, 4)] + [f"k_fw_wide<{t}, {r}>" for t in (8, 12, 13, 14) for r in (1, 2, 3, 4)]
NAMES += [f"k_fw_route<{r}>" for r in (1, 2, 3, 4)] + [f"k_fw_gu<12, {r}>" for r in (1, 2, 3, 4)] + [f"k_fw_down<{a}, {b}, {r}>" for a, b in FW_DOWN for r in (1, 2, 3, 4)]
# attention over a long chat, for the 8-bit cache only
LONG = [f"k_attn_long<{g}, {c}, {r}>" for g in (2, 4, 6, 8) for c in (64, 256) for r in (1, 2)] + ["k_attn_long_merge"]
