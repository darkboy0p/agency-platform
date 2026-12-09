import {AdminShell} from "../../../src/web/AdminShell";
export default function NotAllowed(){return <AdminShell><h1>Not allowed</h1><p className="warn" role="alert">Your administrator account does not have permission to access this page or perform this action.</p><p>Contact an owner if you believe you need access.</p></AdminShell>}
