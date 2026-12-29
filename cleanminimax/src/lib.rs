//! Core (non-UI) logic of cleanminimax: read-only analysis, the session /
//! background-task hierarchy and the manual-confirmation cleanup executor.
//! Kept free of gpui so it can be unit-tested headlessly.

pub mod clean;
pub mod scan;
pub mod tree;
